import express from "express"
import cors from "cors"
import multer from "multer"
import dotenv from "dotenv"
import Stripe from "stripe"
import { fromNodeHeaders, toNodeHandler } from "better-auth/node"
import { ObjectId } from "mongodb"

import { auth } from "./auth.js"
import {
  connectMongo,
  db,
  findUserById,
  mongoClient,
  toObjectId,
  userIdOf,
} from "./db.js"

dotenv.config()

const PORT = process.env.PORT || 5000
const CLIENT_URL = (
  process.env.CLIENT_URL ||
  process.env.CLIENT_URLS?.split(",")[0] ||
  "http://localhost:3000"
).trim()
const CLIENT_URLS = (process.env.CLIENT_URLS || CLIENT_URL)
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean)

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : null

const app = express()

app.set("trust proxy", 1)

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || CLIENT_URLS.includes(origin)) {
        callback(null, true)
        return
      }
      callback(null, false)
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
)

// Better Auth must see the raw request, so mount it before body parsers.
app.all("/api/auth/*splat", toNodeHandler(auth))

app.use(express.json({ limit: "2mb" }))

// Lightweight access log with status + duration. Hosts like Render/Railway only
// surface stdout, and the timings make slow endpoints easy to spot.
app.use((req, res, next) => {
  const startedAt = process.hrtime.bigint()
  res.on("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6
    console.log(
      `[http] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${durationMs.toFixed(1)}ms)`
    )
  })
  next()
})

const usersCollection = db.collection("user")
const servicesCollection = db.collection("service")
const bookingsCollection = db.collection("booking")
const transactionsCollection = db.collection("transaction")

const CATEGORIES = [
  "Photography & Videography",
  "Wedding Venues",
  "Decoration & Florist",
  "Catering Services",
  "Makeup & Styling",
  "Wedding Fashion",
]

const FREE_SERVICE_LIMIT = 3
const SERVICE_STATUSES = ["pending", "approved", "rejected", "disabled"]
const BOOKING_STATUSES = ["pending", "accepted", "rejected", "cancelled"]

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter(_req, file, callback) {
    if (!file.mimetype.startsWith("image/")) {
      callback(new Error("Only image files are allowed."))
      return
    }
    callback(null, true)
  },
})

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function clean(value, max = 500) {
  return typeof value === "string" ? value.trim().slice(0, max) : ""
}

function parsePrice(value) {
  const price = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(price) || price < 0) return null
  return Math.round(price * 100) / 100
}

function isPremium(user) {
  return Boolean(
    user && (user.premium === true || user.subscriptionPlan === "premium")
  )
}

function publicUser(user) {
  if (!user) return null
  return {
    id: userIdOf(user),
    name: user.name ?? "",
    email: user.email ?? "",
    image: user.image ?? "",
    role: user.role ?? "customer",
    isBlocked: user.isBlocked === true,
    premium: isPremium(user),
    subscriptionPlan: user.subscriptionPlan ?? "free",
    businessName: user.businessName ?? "",
    phone: user.phone ?? "",
    bio: user.bio ?? "",
    city: user.city ?? "",
    createdAt: user.createdAt ?? null,
  }
}

/**
 * Verifies the Better Auth session. Supports both the HTTP-only session cookie
 * and `Authorization: Bearer <session token>` (Better Auth bearer plugin).
 * The user and role always come from the database, never from the client.
 */
async function getSessionUser(req) {
  try {
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    })

    if (session?.user) {
      const user = (await findUserById(session.user.id)) ?? session.user
      return { user, session: session.session }
    }
  } catch {
    // Fall through to the bearer token lookup.
  }

  const header = req.headers.authorization
  const token =
    typeof header === "string" && header.startsWith("Bearer ")
      ? header.slice(7).trim()
      : ""

  if (!token) return null

  const stored = await db.collection("session").findOne({ token })
  if (!stored) return null

  const expiresAt = stored.expiresAt ? new Date(stored.expiresAt) : null
  if (expiresAt && expiresAt.getTime() < Date.now()) return null

  const user = await findUserById(stored.userId)
  if (!user) return null

  return { user, session: stored }
}

async function requireAuth(req, res, next) {
  const result = await getSessionUser(req)

  if (!result?.user) {
    res.status(401).json({ error: "Unauthorized. Please sign in." })
    return
  }

  if (result.user.isBlocked === true) {
    res.status(403).json({
      error: "Your account is blocked. Please contact WedPlan support.",
      blocked: true,
    })
    return
  }

  req.user = result.user
  req.userId = userIdOf(result.user)
  req.authSession = result.session
  next()
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      res.status(401).json({ error: "Unauthorized. Please sign in." })
      return
    }
    if (!roles.includes(req.user.role)) {
      res.status(403).json({
        error: `Forbidden. This action requires the ${roles.join(
          " or "
        )} role.`,
      })
      return
    }
    next()
  }
}

function publicServiceFilter() {
  return { status: "approved", isActive: { $ne: false } }
}

function normalizeImages(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter((image) => typeof image === "string" && image.trim())
    .map((image) => image.trim())
    .slice(0, 6)
}

/* -------------------------------------------------------------------------- */
/* Health + categories                                                        */
/* -------------------------------------------------------------------------- */

app.get("/", (_req, res) => {
  res.json({ ok: true, service: "WedPlan API" })
})

app.get("/api/health", async (_req, res) => {
  const startedAt = Date.now()
  try {
    await db.command({ ping: 1 })
    res.json({
      ok: true,
      service: "WedPlan API",
      database: "connected",
      uptimeSeconds: Math.round(process.uptime()),
      latencyMs: Date.now() - startedAt,
      time: new Date().toISOString(),
    })
  } catch (error) {
    console.error("[health]", error)
    res.status(503).json({
      ok: false,
      service: "WedPlan API",
      database: "unavailable",
      time: new Date().toISOString(),
    })
  }
})

app.get("/api/categories", async (_req, res) => {
  try {
    const counts = await servicesCollection
      .aggregate([
        { $match: publicServiceFilter() },
        { $group: { _id: "$category", count: { $sum: 1 } } },
      ])
      .toArray()

    const countMap = new Map(counts.map((row) => [row._id, row.count]))

    res.json({
      categories: CATEGORIES.map((name) => ({
        name,
        count: countMap.get(name) ?? 0,
      })),
    })
  } catch (error) {
    console.error("[categories]", error)
    res.status(500).json({ error: "Could not load categories." })
  }
})

/* -------------------------------------------------------------------------- */
/* Image upload (ImgBB) — key stays server-side                               */
/* -------------------------------------------------------------------------- */

app.post("/api/upload", (req, res, next) => {
  upload.single("image")(req, res, (error) => {
    if (error) {
      res.status(400).json({
        error:
          error.code === "LIMIT_FILE_SIZE"
            ? "Image must be smaller than 5MB."
            : error.message || "Invalid image upload.",
      })
      return
    }
    next()
  })
}, async (req, res) => {
  try {
    if (!process.env.IMGBB_API_KEY) {
      res.status(500).json({ error: "Image hosting is not configured." })
      return
    }
    if (!req.file) {
      res.status(400).json({ error: "No image was uploaded." })
      return
    }

    const form = new FormData()
    form.append(
      "image",
      new Blob([req.file.buffer], { type: req.file.mimetype }),
      req.file.originalname || "wedplan.jpg"
    )
    form.append("name", `wedplan-${Date.now()}`)

    const response = await fetch(
      `https://api.imgbb.com/1/upload?key=${process.env.IMGBB_API_KEY}`,
      { method: "POST", body: form }
    )
    const payload = await response.json()

    if (!response.ok || !payload?.success) {
      res.status(502).json({
        error:
          payload?.error?.message || "ImgBB could not upload this image.",
      })
      return
    }

    res.status(201).json({
      url: payload.data.url,
      displayUrl: payload.data.display_url,
      thumb: payload.data.thumb?.url ?? payload.data.url,
      deleteUrl: payload.data.delete_url,
    })
  } catch (error) {
    console.error("[upload]", error)
    res.status(500).json({ error: "Image upload failed. Please try again." })
  }
})

/* -------------------------------------------------------------------------- */
/* Users                                                                      */
/* -------------------------------------------------------------------------- */

app.get("/api/users/me", requireAuth, async (req, res) => {
  res.json({ user: publicUser(req.user) })
})

app.patch("/api/users/me", requireAuth, async (req, res) => {
  try {
    const body = req.body ?? {}
    const update = {}

    if ("name" in body) {
      const name = clean(body.name, 80)
      if (name.length < 2) {
        res.status(400).json({ error: "Name must be at least 2 characters." })
        return
      }
      update.name = name
    }
    if ("image" in body) update.image = clean(body.image, 500)
    if ("businessName" in body && req.user.role === "vendor") {
      update.businessName = clean(body.businessName, 120)
    }
    if ("phone" in body) update.phone = clean(body.phone, 40)
    if ("city" in body) update.city = clean(body.city, 80)
    if ("bio" in body) update.bio = clean(body.bio, 500)

    // Roles, premium, and block state are never writable here.
    if (Object.keys(update).length === 0) {
      res.status(400).json({ error: "Nothing to update." })
      return
    }

    update.updatedAt = new Date()
    await usersCollection.updateOne(
      { _id: toObjectId(req.user._id) },
      { $set: update }
    )

    const fresh = await findUserById(req.user._id)
    res.json({ user: publicUser(fresh), message: "Profile updated." })
  } catch (error) {
    console.error("[users/me]", error)
    res.status(500).json({ error: "Could not update your profile." })
  }
})

/* -------------------------------------------------------------------------- */
/* Services — public                                                          */
/* -------------------------------------------------------------------------- */

app.get("/api/services", async (req, res) => {
  try {
    const query = { ...publicServiceFilter() }

    const search = clean(req.query.search, 80)
    if (search) {
      query.$or = [
        { serviceName: { $regex: search, $options: "i" } },
        { description: { $regex: search, $options: "i" } },
        { vendorName: { $regex: search, $options: "i" } },
      ]
    }
    if (clean(req.query.category)) query.category = clean(req.query.category)
    if (clean(req.query.location)) {
      query.location = { $regex: clean(req.query.location), $options: "i" }
    }
    if (clean(req.query.vendorId)) query.vendorId = clean(req.query.vendorId)

    let sort = { createdAt: -1 }
    if (req.query.sort === "price_asc") sort = { price: 1 }
    if (req.query.sort === "price_desc") sort = { price: -1 }

    const limit = Math.min(Number(req.query.limit) || 60, 100)
    const services = await servicesCollection
      .find(query)
      .sort(sort)
      .limit(limit)
      .toArray()

    res.json({ services, total: services.length })
  } catch (error) {
    console.error("[services:list]", error)
    res.status(500).json({ error: "Could not load services." })
  }
})

app.get("/api/services/featured", async (_req, res) => {
  try {
    const services = await servicesCollection
      .find(publicServiceFilter())
      .sort({ createdAt: -1 })
      .limit(6)
      .toArray()
    res.json({ services })
  } catch (error) {
    console.error("[services:featured]", error)
    res.status(500).json({ error: "Could not load featured services." })
  }
})

app.get("/api/services/:id", async (req, res) => {
  try {
    const service = await servicesCollection.findOne({
      _id: toObjectId(req.params.id),
    })

    if (!service) {
      res.status(404).json({ error: "This service could not be found." })
      return
    }

    if (service.status !== "approved" || service.isActive === false) {
      const authResult = await getSessionUser(req)
      const user = authResult?.user
      const allowed =
        user &&
        (user.role === "admin" || userIdOf(user) === String(service.vendorId))

      if (!allowed) {
        res.status(404).json({ error: "This service is not available." })
        return
      }
    }

    res.json({ service })
  } catch (error) {
    console.error("[services:detail]", error)
    res.status(500).json({ error: "Could not load this service." })
  }
})

/* -------------------------------------------------------------------------- */
/* Services — vendor                                                          */
/* -------------------------------------------------------------------------- */

app.get("/api/vendor/services", requireAuth, requireRole("vendor", "admin"), async (req, res) => {
  try {
    const query =
      req.user.role === "admin" ? {} : { vendorId: req.userId }
    const services = await servicesCollection
      .find(query)
      .sort({ createdAt: -1 })
      .toArray()
    res.json({ services })
  } catch (error) {
    console.error("[vendor:services]", error)
    res.status(500).json({ error: "Could not load your services." })
  }
})

app.post(
  "/api/services",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    try {
      const body = req.body ?? {}
      const serviceName = clean(body.serviceName, 120)
      const category = clean(body.category, 80)
      const description = clean(body.description, 2000)
      const location = clean(body.location, 120)
      const price = parsePrice(body.price)
      const images = normalizeImages(body.images)

      if (!serviceName || !category || !description || !location) {
        res.status(400).json({ error: "Please complete every required field." })
        return
      }
      if (!CATEGORIES.includes(category)) {
        res.status(400).json({ error: "Choose a valid service category." })
        return
      }
      if (price === null) {
        res.status(400).json({ error: "Enter a valid price." })
        return
      }
      if (images.length === 0) {
        res.status(400).json({ error: "Add at least one service image." })
        return
      }

      if (!isPremium(req.user)) {
        const activeCount = await servicesCollection.countDocuments({
          vendorId: req.userId,
          status: { $in: ["pending", "approved"] },
        })
        if (activeCount >= FREE_SERVICE_LIMIT) {
          res.status(403).json({
            error: `The Free plan includes ${FREE_SERVICE_LIMIT} active services. Upgrade to Premium for unlimited listings.`,
            upgradeRequired: true,
            limit: FREE_SERVICE_LIMIT,
            count: activeCount,
          })
          return
        }
      }

      const now = new Date()
      const service = {
        vendorId: req.userId,
        vendorName: req.user.name ?? "",
        vendorEmail: req.user.email ?? "",
        vendorImage: req.user.image ?? "",
        businessName: req.user.businessName ?? req.user.name ?? "",
        serviceName,
        category,
        description,
        price,
        location,
        images,
        status: "pending",
        isActive: true,
        createdAt: now,
        updatedAt: now,
      }

      const result = await servicesCollection.insertOne(service)
      res.status(201).json({
        service: { ...service, _id: result.insertedId },
        message: "Service submitted for review.",
      })
    } catch (error) {
      console.error("[services:create]", error)
      res.status(500).json({ error: "Could not create this service." })
    }
  }
)

app.patch(
  "/api/services/:id",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    try {
      const service = await servicesCollection.findOne({
        _id: toObjectId(req.params.id),
      })
      if (!service) {
        res.status(404).json({ error: "Service not found." })
        return
      }
      if (String(service.vendorId) !== req.userId) {
        res.status(403).json({ error: "You can only edit your own services." })
        return
      }

      const body = req.body ?? {}
      const update = { updatedAt: new Date() }

      if ("serviceName" in body) {
        const value = clean(body.serviceName, 120)
        if (!value) {
          res.status(400).json({ error: "Service name is required." })
          return
        }
        update.serviceName = value
      }
      if ("category" in body) {
        const value = clean(body.category, 80)
        if (!CATEGORIES.includes(value)) {
          res.status(400).json({ error: "Choose a valid category." })
          return
        }
        update.category = value
      }
      if ("description" in body) {
        const value = clean(body.description, 2000)
        if (!value) {
          res.status(400).json({ error: "Description is required." })
          return
        }
        update.description = value
      }
      if ("location" in body) {
        const value = clean(body.location, 120)
        if (!value) {
          res.status(400).json({ error: "Location is required." })
          return
        }
        update.location = value
      }
      if ("price" in body) {
        const value = parsePrice(body.price)
        if (value === null) {
          res.status(400).json({ error: "Enter a valid price." })
          return
        }
        update.price = value
      }
      if ("images" in body) {
        const value = normalizeImages(body.images)
        if (value.length === 0) {
          res.status(400).json({ error: "Add at least one image." })
          return
        }
        update.images = value
      }
      if ("isActive" in body) {
        update.isActive = body.isActive === true
      }

      // A rejected service goes back to review once the vendor edits it.
      if (service.status === "rejected") {
        update.status = "pending"
      }

      await servicesCollection.updateOne(
        { _id: toObjectId(req.params.id) },
        { $set: update }
      )
      const fresh = await servicesCollection.findOne({
        _id: toObjectId(req.params.id),
      })
      res.json({ service: fresh, message: "Service updated." })
    } catch (error) {
      console.error("[services:update]", error)
      res.status(500).json({ error: "Could not update this service." })
    }
  }
)

app.delete(
  "/api/services/:id",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    try {
      const service = await servicesCollection.findOne({
        _id: toObjectId(req.params.id),
      })
      if (!service) {
        res.status(404).json({ error: "Service not found." })
        return
      }
      if (String(service.vendorId) !== req.userId) {
        res.status(403).json({ error: "You can only delete your own services." })
        return
      }
      await servicesCollection.deleteOne({ _id: toObjectId(req.params.id) })
      res.json({ message: "Service deleted." })
    } catch (error) {
      console.error("[services:delete]", error)
      res.status(500).json({ error: "Could not delete this service." })
    }
  }
)

/* -------------------------------------------------------------------------- */
/* Bookings                                                                   */
/* -------------------------------------------------------------------------- */

app.post(
  "/api/bookings",
  requireAuth,
  requireRole("customer"),
  async (req, res) => {
    try {
      const body = req.body ?? {}
      const serviceId = clean(body.serviceId, 40)
      const eventDate = clean(body.eventDate, 40)
      const eventLocation = clean(body.eventLocation, 160)
      const message = clean(body.message, 1000)

      if (!serviceId || !eventDate || !eventLocation) {
        res.status(400).json({
          error: "Event date and event location are required.",
        })
        return
      }

      const parsedDate = new Date(eventDate)
      if (Number.isNaN(parsedDate.getTime())) {
        res.status(400).json({ error: "Enter a valid event date." })
        return
      }
      const today = new Date()
      today.setHours(0, 0, 0, 0)
      if (parsedDate < today) {
        res.status(400).json({ error: "Event date cannot be in the past." })
        return
      }

      const service = await servicesCollection.findOne({
        _id: toObjectId(serviceId),
      })
      if (!service) {
        res.status(404).json({ error: "Service not found." })
        return
      }
      if (service.status !== "approved" || service.isActive === false) {
        res.status(400).json({
          error: "This service is not currently accepting bookings.",
        })
        return
      }
      if (String(service.vendorId) === req.userId) {
        res.status(403).json({ error: "You cannot book your own service." })
        return
      }

      const duplicate = await bookingsCollection.findOne({
        customerId: req.userId,
        serviceId,
        eventDate,
        status: { $in: ["pending", "accepted"] },
      })
      if (duplicate) {
        res.status(409).json({
          error:
            "You already have an active booking request for this service on that date.",
        })
        return
      }

      const booking = {
        serviceId,
        serviceName: service.serviceName,
        serviceImage: service.images?.[0] ?? "",
        category: service.category,
        price: service.price,
        vendorId: service.vendorId,
        vendorName: service.businessName || service.vendorName || "",
        vendorEmail: service.vendorEmail ?? "",
        customerId: req.userId,
        customerName: req.user.name ?? "",
        customerEmail: req.user.email ?? "",
        customerImage: req.user.image ?? "",
        eventDate,
        eventLocation,
        message,
        status: "pending",
        createdAt: new Date(),
      }

      const result = await bookingsCollection.insertOne(booking)
      res.status(201).json({
        booking: { ...booking, _id: result.insertedId },
        message: "Booking request sent to the vendor.",
      })
    } catch (error) {
      console.error("[bookings:create]", error)
      res.status(500).json({ error: "Could not submit this booking request." })
    }
  }
)

app.get(
  "/api/bookings/mine",
  requireAuth,
  requireRole("customer"),
  async (req, res) => {
    try {
      const bookings = await bookingsCollection
        .find({ customerId: req.userId })
        .sort({ createdAt: -1 })
        .toArray()
      res.json({ bookings })
    } catch (error) {
      console.error("[bookings:mine]", error)
      res.status(500).json({ error: "Could not load your bookings." })
    }
  }
)

app.patch(
  "/api/bookings/:id/cancel",
  requireAuth,
  requireRole("customer"),
  async (req, res) => {
    try {
      const booking = await bookingsCollection.findOne({
        _id: toObjectId(req.params.id),
      })
      if (!booking) {
        res.status(404).json({ error: "Booking not found." })
        return
      }
      if (String(booking.customerId) !== req.userId) {
        res.status(403).json({ error: "You can only cancel your own bookings." })
        return
      }
      if (booking.status !== "pending") {
        res.status(400).json({
          error: "Only pending booking requests can be cancelled.",
        })
        return
      }

      await bookingsCollection.updateOne(
        { _id: toObjectId(req.params.id) },
        { $set: { status: "cancelled", updatedAt: new Date() } }
      )
      res.json({ message: "Booking request cancelled." })
    } catch (error) {
      console.error("[bookings:cancel]", error)
      res.status(500).json({ error: "Could not cancel this booking." })
    }
  }
)

app.get(
  "/api/vendor/bookings",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    try {
      const bookings = await bookingsCollection
        .find({ vendorId: req.userId })
        .sort({ createdAt: -1 })
        .toArray()
      res.json({ bookings })
    } catch (error) {
      console.error("[vendor:bookings]", error)
      res.status(500).json({ error: "Could not load booking requests." })
    }
  }
)

app.patch(
  "/api/vendor/bookings/:id",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    try {
      const status = clean(req.body?.status, 20)
      if (!["accepted", "rejected"].includes(status)) {
        res.status(400).json({ error: "Choose accept or reject." })
        return
      }

      const booking = await bookingsCollection.findOne({
        _id: toObjectId(req.params.id),
      })
      if (!booking) {
        res.status(404).json({ error: "Booking not found." })
        return
      }
      if (String(booking.vendorId) !== req.userId) {
        res.status(403).json({
          error: "You can only manage bookings for your own services.",
        })
        return
      }
      if (booking.status !== "pending") {
        res.status(400).json({
          error: "This request has already been processed.",
        })
        return
      }

      await bookingsCollection.updateOne(
        { _id: toObjectId(req.params.id) },
        { $set: { status, updatedAt: new Date() } }
      )
      res.json({ message: `Booking request ${status}.` })
    } catch (error) {
      console.error("[vendor:booking-update]", error)
      res.status(500).json({ error: "Could not update this booking." })
    }
  }
)

/* -------------------------------------------------------------------------- */
/* Stripe — Checkout + server-side verification (no webhooks)                 */
/* -------------------------------------------------------------------------- */

const PREMIUM_AMOUNT_LABEL = 49

app.get(
  "/api/stripe/status",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    res.json({
      premium: isPremium(req.user),
      subscriptionPlan: req.user.subscriptionPlan ?? "free",
      businessName: req.user.businessName ?? "",
    })
  }
)

app.post(
  "/api/stripe/create-checkout-session",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    try {
      if (!stripe || !process.env.STRIPE_PRICE_ID) {
        res.status(500).json({ error: "Stripe is not configured on the server." })
        return
      }
      if (isPremium(req.user)) {
        res.status(409).json({
          error: "You are already a Premium vendor.",
          alreadyPremium: true,
        })
        return
      }

      const successUrl = `${CLIENT_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}`
      const cancelUrl = `${CLIENT_URL}/payment/cancel`

      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        customer_email: req.user.email,
        client_reference_id: req.userId,
        line_items: [{ price: process.env.STRIPE_PRICE_ID, quantity: 1 }],
        metadata: {
          userId: req.userId,
          email: req.user.email ?? "",
          plan: "premium",
        },
        success_url: successUrl,
        cancel_url: cancelUrl,
        allow_promotion_codes: true,
      })

      // Remember the session so the verify endpoint can confirm ownership.
      await db.collection("checkout_session").updateOne(
        { stripeSessionId: session.id },
        {
          $setOnInsert: {
            stripeSessionId: session.id,
            userId: req.userId,
            email: req.user.email ?? "",
            status: "created",
            createdAt: new Date(),
          },
        },
        { upsert: true }
      )

      res.status(201).json({ url: session.url, sessionId: session.id })
    } catch (error) {
      console.error("[stripe:checkout]", error)
      if (error?.type === "StripeInvalidRequestError" && error?.code === "resource_missing") {
        res.status(500).json({
          error:
            "Premium checkout is temporarily unavailable: the configured Stripe price was not found for this Stripe account.",
          code: "STRIPE_PRICE_UNAVAILABLE",
        })
        return
      }
      res.status(500).json({ error: "Could not start checkout. Please try again." })
    }
  }
)

app.post(
  "/api/stripe/verify-payment",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    try {
      if (!stripe || !process.env.STRIPE_PRICE_ID) {
        res.status(500).json({ error: "Stripe is not configured on the server." })
        return
      }

      const sessionId = clean(req.body?.sessionId, 200)
      if (!sessionId) {
        res.status(400).json({ error: "sessionId is required." })
        return
      }

      const session = await stripe.checkout.sessions.retrieve(sessionId, {
        expand: ["line_items.data.price"],
      })

      if (session.mode !== "payment") {
        res.status(400).json({ error: "Unexpected checkout mode." })
        return
      }
      if (session.payment_status !== "paid" || session.status !== "complete") {
        res.status(400).json({
          success: false,
          error: "This payment has not been completed.",
        })
        return
      }

      const metadataUserId = String(session.metadata?.userId ?? "")
      if (!metadataUserId || metadataUserId !== req.userId) {
        res.status(403).json({
          success: false,
          error: "This payment does not belong to your account.",
        })
        return
      }

      const lineItems = session.line_items?.data ?? []
      const expectedPrice = process.env.STRIPE_PRICE_ID
      const matches =
        lineItems.length === 1 &&
        lineItems[0]?.price?.id === expectedPrice &&
        lineItems[0]?.quantity === 1

      if (!matches) {
        res.status(400).json({
          success: false,
          error: "The purchased plan does not match WedPlan Premium.",
        })
        return
      }

      // Idempotent: the unique session id means repeated verifications are safe.
      const record = {
        vendorId: req.userId,
        vendorEmail: req.user.email ?? "",
        vendorName: req.user.businessName || req.user.name || "",
        plan: "premium",
        amount: (session.amount_total ?? 0) / 100,
        currency: session.currency ?? "usd",
        stripeSessionId: session.id,
        stripePaymentIntentId:
          typeof session.payment_intent === "string"
            ? session.payment_intent
            : session.payment_intent?.id ?? "",
        priceId: lineItems[0]?.price?.id ?? "",
        status: "paid",
        paymentStatus: session.payment_status,
        customerEmail: session.customer_details?.email ?? req.user.email ?? "",
        createdAt: new Date(),
        verifiedAt: new Date(),
      }

      const insert = await transactionsCollection.updateOne(
        { stripeSessionId: session.id },
        { $setOnInsert: record },
        { upsert: true }
      )

      await usersCollection.updateOne(
        { _id: toObjectId(req.user._id) },
        {
          $set: {
            premium: true,
            subscriptionPlan: "premium",
            premiumActivatedAt: new Date(),
            premiumSessionId: session.id,
            updatedAt: new Date(),
          },
        }
      )

      await db.collection("checkout_session").updateOne(
        { stripeSessionId: session.id },
        { $set: { status: "completed", verifiedAt: new Date() } }
      )

      const fresh = await findUserById(req.user._id)

      res.json({
        success: true,
        alreadyVerified: insert.upsertedCount === 0,
        message: "Premium activated. Welcome to WedPlan Premium!",
        user: publicUser(fresh),
        transaction: record,
      })
    } catch (error) {
      console.error("[stripe:verify]", error)
      if (error?.type === "StripeInvalidRequestError") {
        res.status(400).json({
          success: false,
          error:
            "We could not find that checkout session in Stripe. Check the receipt link or contact support.",
        })
        return
      }
      res.status(500).json({
        success: false,
        error: "Could not verify this payment. Please try again.",
      })
    }
  }
)

/* -------------------------------------------------------------------------- */
/* Dashboard stats                                                            */
/* -------------------------------------------------------------------------- */

app.get(
  "/api/stats/vendor",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    try {
      const [totalServices, activeServices, pendingBookings, acceptedBookings, bookings] =
        await Promise.all([
          servicesCollection.countDocuments({ vendorId: req.userId }),
          servicesCollection.countDocuments({
            vendorId: req.userId,
            status: "approved",
            isActive: { $ne: false },
          }),
          bookingsCollection.countDocuments({
            vendorId: req.userId,
            status: "pending",
          }),
          bookingsCollection.countDocuments({
            vendorId: req.userId,
            status: "accepted",
          }),
          bookingsCollection.countDocuments({ vendorId: req.userId }),
        ])

      res.json({
        stats: {
          totalServices,
          activeServices,
          pendingBookings,
          acceptedBookings,
          totalBookings: bookings,
          premium: isPremium(req.user),
          subscriptionPlan: req.user.subscriptionPlan ?? "free",
          freeLimit: FREE_SERVICE_LIMIT,
        },
      })
    } catch (error) {
      console.error("[stats:vendor]", error)
      res.status(500).json({ error: "Could not load vendor stats." })
    }
  }
)

app.get(
  "/api/stats/customer",
  requireAuth,
  requireRole("customer"),
  async (req, res) => {
    try {
      const [total, pending, accepted, rejected, cancelled] = await Promise.all([
        bookingsCollection.countDocuments({ customerId: req.userId }),
        bookingsCollection.countDocuments({
          customerId: req.userId,
          status: "pending",
        }),
        bookingsCollection.countDocuments({
          customerId: req.userId,
          status: "accepted",
        }),
        bookingsCollection.countDocuments({
          customerId: req.userId,
          status: "rejected",
        }),
        bookingsCollection.countDocuments({
          customerId: req.userId,
          status: "cancelled",
        }),
      ])
      res.json({
        stats: { total, pending, accepted, rejected, cancelled },
      })
    } catch (error) {
      console.error("[stats:customer]", error)
      res.status(500).json({ error: "Could not load your stats." })
    }
  }
)

app.get(
  "/api/stats/admin",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    try {
      const [
        totalUsers,
        totalVendors,
        totalCustomers,
        totalServices,
        pendingServices,
        totalTransactions,
        revenue,
        totalBookings,
      ] = await Promise.all([
        usersCollection.countDocuments({}),
        usersCollection.countDocuments({ role: "vendor" }),
        usersCollection.countDocuments({ role: "customer" }),
        servicesCollection.countDocuments({}),
        servicesCollection.countDocuments({ status: "pending" }),
        transactionsCollection.countDocuments({ status: "paid" }),
        transactionsCollection
          .aggregate([
            { $match: { status: "paid" } },
            { $group: { _id: null, total: { $sum: "$amount" } } },
          ])
          .toArray(),
        bookingsCollection.countDocuments({}),
      ])

      res.json({
        stats: {
          totalUsers,
          totalVendors,
          totalCustomers,
          totalServices,
          pendingServices,
          totalTransactions,
          totalBookings,
          revenue: revenue[0]?.total ?? 0,
        },
      })
    } catch (error) {
      console.error("[stats:admin]", error)
      res.status(500).json({ error: "Could not load admin stats." })
    }
  }
)

/* -------------------------------------------------------------------------- */
/* Admin                                                                      */
/* -------------------------------------------------------------------------- */

app.get(
  "/api/admin/users",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    try {
      const query = {}
      const search = clean(req.query.search, 120)
      if (search) {
        query.$or = [
          { name: { $regex: search, $options: "i" } },
          { email: { $regex: search, $options: "i" } },
        ]
      }
      const role = clean(req.query.role, 20)
      if (["admin", "vendor", "customer"].includes(role)) query.role = role

      const users = await usersCollection
        .find(query, {
          projection: {
            name: 1,
            email: 1,
            image: 1,
            role: 1,
            isBlocked: 1,
            premium: 1,
            subscriptionPlan: 1,
            businessName: 1,
            createdAt: 1,
          },
        })
        .sort({ createdAt: -1 })
        .limit(300)
        .toArray()

      res.json({ users: users.map(publicUser) })
    } catch (error) {
      console.error("[admin:users]", error)
      res.status(500).json({ error: "Could not load users." })
    }
  }
)

app.patch(
  "/api/admin/users/:id/block",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    try {
      const target = await findUserById(req.params.id)
      if (!target) {
        res.status(404).json({ error: "User not found." })
        return
      }
      if (userIdOf(target) === req.userId) {
        res.status(400).json({ error: "You cannot block your own account." })
        return
      }
      if (target.role === "admin") {
        res.status(403).json({ error: "Admin accounts cannot be blocked." })
        return
      }

      const blocked = req.body?.blocked === true
      await usersCollection.updateOne(
        { _id: toObjectId(target._id) },
        { $set: { isBlocked: blocked, updatedAt: new Date() } }
      )

      if (blocked) {
        await db
          .collection("session")
          .deleteMany({ userId: target._id })
          .catch(() => {})
      }

      const fresh = await findUserById(target._id)
      res.json({
        user: publicUser(fresh),
        message: blocked ? "User blocked." : "User unblocked.",
      })
    } catch (error) {
      console.error("[admin:block]", error)
      res.status(500).json({ error: "Could not update this user." })
    }
  }
)

app.get(
  "/api/admin/services",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    try {
      const query = {}
      const search = clean(req.query.search, 120)
      if (search) {
        query.$or = [
          { serviceName: { $regex: search, $options: "i" } },
          { vendorName: { $regex: search, $options: "i" } },
          { location: { $regex: search, $options: "i" } },
        ]
      }
      const status = clean(req.query.status, 20)
      if (SERVICE_STATUSES.includes(status)) query.status = status

      const services = await servicesCollection
        .find(query)
        .sort({ createdAt: -1 })
        .limit(300)
        .toArray()
      res.json({ services })
    } catch (error) {
      console.error("[admin:services]", error)
      res.status(500).json({ error: "Could not load services." })
    }
  }
)

app.patch(
  "/api/admin/services/:id/status",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    try {
      const status = clean(req.body?.status, 20)
      if (!SERVICE_STATUSES.includes(status)) {
        res.status(400).json({ error: "Invalid service status." })
        return
      }

      const service = await servicesCollection.findOne({
        _id: toObjectId(req.params.id),
      })
      if (!service) {
        res.status(404).json({ error: "Service not found." })
        return
      }

      await servicesCollection.updateOne(
        { _id: toObjectId(req.params.id) },
        {
          $set: {
            status,
            isActive: status === "approved",
            reviewedBy: req.userId,
            reviewedAt: new Date(),
            updatedAt: new Date(),
          },
        }
      )

      const fresh = await servicesCollection.findOne({
        _id: toObjectId(req.params.id),
      })
      res.json({ service: fresh, message: `Service ${status}.` })
    } catch (error) {
      console.error("[admin:service-status]", error)
      res.status(500).json({ error: "Could not update this service." })
    }
  }
)

app.delete(
  "/api/admin/services/:id",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    try {
      const result = await servicesCollection.deleteOne({
        _id: toObjectId(req.params.id),
      })
      if (result.deletedCount === 0) {
        res.status(404).json({ error: "Service not found." })
        return
      }
      res.json({ message: "Service deleted." })
    } catch (error) {
      console.error("[admin:service-delete]", error)
      res.status(500).json({ error: "Could not delete this service." })
    }
  }
)

app.get(
  "/api/admin/transactions",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    try {
      const transactions = await transactionsCollection
        .find({})
        .sort({ createdAt: -1 })
        .limit(300)
        .toArray()
      res.json({ transactions })
    } catch (error) {
      console.error("[admin:transactions]", error)
      res.status(500).json({ error: "Could not load transactions." })
    }
  }
)

app.get(
  "/api/vendor/transactions",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    try {
      const transactions = await transactionsCollection
        .find({ vendorId: req.userId })
        .sort({ createdAt: -1 })
        .toArray()
      res.json({ transactions })
    } catch (error) {
      console.error("[vendor:transactions]", error)
      res.status(500).json({ error: "Could not load transactions." })
    }
  }
)

/* -------------------------------------------------------------------------- */
/* Errors + bootstrap                                                         */
/* -------------------------------------------------------------------------- */

app.use((req, res) => {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` })
})

app.use((error, _req, res, _next) => {
  console.error("[unhandled]", error)
  res.status(500).json({ error: "Something went wrong on the server." })
})

async function ensureIndexes() {
  await Promise.all([
    transactionsCollection.createIndex(
      { stripeSessionId: 1 },
      { unique: true, sparse: true }
    ),
    servicesCollection.createIndex({ vendorId: 1, status: 1 }),
    servicesCollection.createIndex({ category: 1, location: 1 }),
    bookingsCollection.createIndex({ vendorId: 1, status: 1 }),
    bookingsCollection.createIndex({ customerId: 1, createdAt: -1 }),
  ])
}

await connectMongo()
await ensureIndexes()

const server = app.listen(PORT, () => {
  console.log(`[wedplan] API listening on http://localhost:${PORT}`)
  console.log(`[wedplan] allowed client origins: ${CLIENT_URLS.join(", ")}`)
  console.log(
    `[wedplan] premium price id configured: ${Boolean(
      process.env.STRIPE_PRICE_ID
    )}`
  )
})

/**
 * Close the HTTP server and the Mongo client on deploy/restart signals so
 * in-flight requests finish and Atlas does not keep dead connections around.
 */
let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[wedplan] ${signal} received — shutting down`)

  const forceExit = setTimeout(() => {
    console.error("[wedplan] shutdown timed out, exiting")
    process.exit(1)
  }, 10_000)
  forceExit.unref()

  server.close(async () => {
    try {
      await mongoClient.close()
    } finally {
      process.exit(0)
    }
  })
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    void shutdown(signal)
  })
}
