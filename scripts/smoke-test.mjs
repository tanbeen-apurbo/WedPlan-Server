/**
 * End-to-end API smoke test.
 *
 * Requires the API to be running and the demo data to be seeded:
 *   npm run seed
 *   npm run dev        # in another terminal
 *   npm run smoke      # in this terminal
 *
 * Bookings created by the test are removed from MongoDB at the end. A real
 * Stripe payment cannot be automated, so the suite only checks checkout
 * creation and rejection of fabricated sessions.
 */
import { connectMongo, db, mongoClient, toObjectId } from "../db.js"

const BASE_URL = (process.env.SMOKE_BASE_URL || "http://localhost:5000").replace(/\/$/, "")
const ORIGIN = process.env.CLIENT_URL || "http://localhost:3000"

const accounts = {
  admin: {
    email: process.env.SMOKE_ADMIN_EMAIL || "admin@wedplan.com",
    password: process.env.SMOKE_ADMIN_PASSWORD || "Admin1234",
  },
  vendor: {
    email: process.env.SMOKE_VENDOR_EMAIL || "vendor@wedplan.com",
    password: process.env.SMOKE_VENDOR_PASSWORD || "Vendor1234",
  },
  customer: {
    email: process.env.SMOKE_CUSTOMER_EMAIL || "customer@wedplan.com",
    password: process.env.SMOKE_CUSTOMER_PASSWORD || "Customer1234",
  },
}

const createdBookingIds = []
const checks = []

function check(name, ok, extra = "") {
  checks.push({ name, ok })
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? ` - ${extra}` : ""}`)
}

async function request(path, { method = "GET", token, body } = {}) {
  const headers = { Origin: ORIGIN }
  if (body !== undefined) headers["Content-Type"] = "application/json"
  if (token) headers.Authorization = `Bearer ${token}`

  const res = await fetch(BASE_URL + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = text
  }
  return { status: res.status, data }
}

async function signIn({ email, password }) {
  const res = await fetch(`${BASE_URL}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  })
  const data = await res.json()
  if (!res.ok) {
    throw new Error(`Sign-in failed for ${email}: ${JSON.stringify(data)}`)
  }
  return { token: res.headers.get("set-auth-token"), user: data.user }
}

async function run() {
  const health = await request("/api/health")
  check(
    "health endpoint reports a connected database",
    health.status === 200 && health.data.ok === true && health.data.database === "connected"
  )

  const categories = await request("/api/categories")
  check("categories are listed", categories.status === 200 && categories.data.categories.length > 0)

  const services = await request("/api/services?limit=50")
  const list = services.data.services ?? []
  check("approved services are public", services.status === 200 && list.length > 0, `${list.length} listings`)

  const featured = await request("/api/services/featured")
  check("featured services return six items", featured.status === 200 && featured.data.services.length === 6)

  const search = await request("/api/services?search=photography&sort=price-asc")
  check("search and sort work", search.status === 200 && search.data.services.length > 0)

  if (list[0]) {
    const detail = await request(`/api/services/${list[0]._id}`)
    check("service detail is public", detail.status === 200 && detail.data.service._id === list[0]._id)
  }

  const anonymous = await request("/api/users/me")
  check("profile rejects anonymous requests", anonymous.status === 401)

  const wrongPassword = await request("/api/auth/sign-in/email", {
    method: "POST",
    body: { email: accounts.customer.email, password: "wrong-password" },
  })
  check("wrong password is rejected", wrongPassword.status === 401)

  const customer = await signIn(accounts.customer)
  const vendor = await signIn(accounts.vendor)
  const admin = await signIn(accounts.admin)
  check("customer can sign in", customer.user.role === "customer")
  check("vendor can sign in", vendor.user.role === "vendor")
  check("admin can sign in", admin.user.role === "admin")

  const forbiddenStats = await request("/api/stats/admin", { token: customer.token })
  check("customer cannot read admin stats", forbiddenStats.status === 403)

  const forbiddenBookings = await request("/api/bookings/mine", { token: vendor.token })
  check("vendor cannot read customer bookings", forbiddenBookings.status === 403)

  const vendorServices = await request("/api/vendor/services", { token: vendor.token })
  check("vendor sees own services", vendorServices.status === 200 && vendorServices.data.services.length > 0)

  const stripeStatus = await request("/api/stripe/status", { token: vendor.token })
  check("stripe status is reachable", stripeStatus.status === 200 && typeof stripeStatus.data.premium === "boolean")

  const adminStats = await request("/api/stats/admin", { token: admin.token })
  check("admin stats are available", adminStats.status === 200 && adminStats.data.stats.totalUsers >= 3)

  const adminUsers = await request("/api/admin/users", { token: admin.token })
  check("admin can list users", adminUsers.status === 200 && adminUsers.data.users.length >= 3)

  const adminServices = await request("/api/admin/services", { token: admin.token })
  check("admin can list services", adminServices.status === 200 && adminServices.data.services.length > 0)

  const adminTransactions = await request("/api/admin/transactions", { token: admin.token })
  check("admin can read transactions", adminTransactions.status === 200)

  const target = list.find((service) => service.vendorEmail === accounts.vendor.email) ?? list[0]
  const stamp = Date.now()
  const dateA = new Date(Date.UTC(2031, 0, 1) + (stamp % 300) * 86400000).toISOString().slice(0, 10)
  const dateB = new Date(Date.UTC(2033, 0, 1) + (stamp % 300) * 86400000).toISOString().slice(0, 10)

  if (target) {
    const payload = {
      serviceId: target._id,
      eventDate: dateA,
      eventLocation: "Dhaka",
      message: "Automated smoke test booking",
    }

    const booking = await request("/api/bookings", { method: "POST", token: customer.token, body: payload })
    const bookingId = booking.data.booking?._id
    if (bookingId) createdBookingIds.push(bookingId)
    check("customer can request a booking", booking.status === 201 && Boolean(bookingId))

    if (bookingId) {
      const duplicate = await request("/api/bookings", { method: "POST", token: customer.token, body: payload })
      check("duplicate request is blocked", duplicate.status === 409 || duplicate.status === 400)

      const mine = await request("/api/bookings/mine", { token: customer.token })
      check("customer sees the new request", (mine.data.bookings ?? []).some((item) => item._id === bookingId))

      const vendorBookings = await request("/api/vendor/bookings", { token: vendor.token })
      const visible = (vendorBookings.data.bookings ?? []).some((item) => item._id === bookingId)
      check("vendor sees the request", visible)

      if (visible) {
        const accept = await request(`/api/vendor/bookings/${bookingId}`, {
          method: "PATCH",
          token: vendor.token,
          body: { status: "accepted" },
        })
        check("vendor can accept a request", accept.status === 200)
      }

      const cancelAccepted = await request(`/api/bookings/${bookingId}/cancel`, {
        method: "PATCH",
        token: customer.token,
      })
      check("accepted request cannot be cancelled", cancelAccepted.status === 400)

      const second = await request("/api/bookings", {
        method: "POST",
        token: customer.token,
        body: { ...payload, eventDate: dateB },
      })
      const secondId = second.data.booking?._id
      if (secondId) createdBookingIds.push(secondId)
      const cancelPending = await request(`/api/bookings/${secondId}/cancel`, {
        method: "PATCH",
        token: customer.token,
      })
      check("pending request can be cancelled", cancelPending.status === 200)
    }
  }

  const ownServices = (vendorServices.data.services ?? []).filter(
    (service) => service.status !== "rejected" && service.isActive !== false
  )
  const createService = await request("/api/services", {
    method: "POST",
    token: vendor.token,
    body: {
      serviceName: "Automated smoke test listing",
      category: "Photography & Videography",
      description: "Temporary listing created by npm run smoke.",
      price: 100,
      location: "Dhaka",
      images: ["https://images.unsplash.com/photo-1519741497674-611481863552?auto=format&fit=crop&w=1400&q=80"],
    },
  })
  if (ownServices.length >= 3) {
    check(
      "free plan limit is enforced",
      createService.status === 403 && createService.data?.upgradeRequired === true
    )
  } else {
    check("vendor can create a listing under the limit", createService.status === 201)
    const createdServiceId = createService.data?.service?._id
    if (createdServiceId) {
      await request(`/api/services/${createdServiceId}`, { method: "DELETE", token: vendor.token })
    }
  }

  const checkout = await request("/api/stripe/create-checkout-session", {
    method: "POST",
    token: vendor.token,
    body: { plan: "premium" },
  })
  if (checkout.data?.code === "STRIPE_PRICE_UNAVAILABLE") {
    check(
      "checkout reports a missing Stripe price clearly",
      checkout.status === 500,
      "configure STRIPE_PRICE_ID for this Stripe account"
    )
  } else if (checkout.status === 409 && checkout.data?.alreadyPremium) {
    check("checkout recognises an existing Premium vendor", true)
  } else {
    check(
      "checkout session is created",
      checkout.status === 201 && /checkout\.stripe\.com/.test(checkout.data?.url ?? "")
    )
  }

  const fakeSession = await request("/api/stripe/verify-payment", {
    method: "POST",
    token: vendor.token,
    body: { sessionId: "cs_test_automated_smoke_test" },
  })
  check("fabricated checkout session is rejected", fakeSession.status === 400)

  const pending = await request("/api/admin/services?status=pending", { token: admin.token })
  const pendingService = (pending.data.services ?? [])[0]
  if (pendingService) {
    const approve = await request(`/api/admin/services/${pendingService._id}/status`, {
      method: "PATCH",
      token: admin.token,
      body: { status: "approved" },
    })
    const restore = await request(`/api/admin/services/${pendingService._id}/status`, {
      method: "PATCH",
      token: admin.token,
      body: { status: "pending" },
    })
    check("admin can approve and restore a listing", approve.status === 200 && restore.status === 200)
  }

  const managedCustomer = (adminUsers.data.users ?? []).find((user) => user.role === "customer")
  if (managedCustomer) {
    const block = await request(`/api/admin/users/${managedCustomer.id}/block`, {
      method: "PATCH",
      token: admin.token,
      body: { blocked: true },
    })
    const blockedAccess = await request("/api/users/me", { token: customer.token })
    const unblock = await request(`/api/admin/users/${managedCustomer.id}/block`, {
      method: "PATCH",
      token: admin.token,
      body: { blocked: false },
    })
    const freshLogin = await signIn(accounts.customer)
    check(
      "block revokes sessions and unblock allows sign-in",
      block.status === 200 && blockedAccess.status === 401 && unblock.status === 200 && freshLogin.token
    )
  }

  const managedAdmin = (adminUsers.data.users ?? []).find((user) => user.role === "admin")
  if (managedAdmin) {
    const blockAdmin = await request(`/api/admin/users/${managedAdmin.id}/block`, {
      method: "PATCH",
      token: admin.token,
      body: { blocked: true },
    })
    check("admin accounts cannot be blocked", blockAdmin.status >= 400)
  }

  return checks
}

async function cleanup() {
  if (createdBookingIds.length === 0) return
  await connectMongo()
  const result = await db
    .collection("booking")
    .deleteMany({ _id: { $in: createdBookingIds.map((id) => toObjectId(id)) } })
  console.log(`\nCleaned up ${result.deletedCount} booking(s) created by the smoke test.`)
}

let failed = 0
try {
  const results = await run()
  failed = results.filter((item) => !item.ok).length
  console.log(`\n${results.length - failed}/${results.length} checks passed`)
} catch (error) {
  console.error("\nSmoke test crashed:", error)
  failed = 1
} finally {
  try {
    await cleanup()
  } catch (error) {
    console.error("Cleanup failed:", error)
  }
  await mongoClient.close().catch(() => {})
}

process.exit(failed === 0 ? 0 : 1)
