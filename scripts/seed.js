import "dotenv/config"
import { auth } from "../auth.js"
import { connectMongo, db, toObjectId } from "../db.js"

/**
 * Creates demo accounts and wedding services so the homepage, browse page and
 * dashboards are populated immediately after cloning the project.
 *
 * Demo credentials (also in README):
 *   admin@wedplan.com    / Admin1234     (promoted to admin)
 *   vendor@wedplan.com   / Vendor1234    (free vendor)
 *   studio@wedplan.com   / Studio1234    (premium vendor)
 *   customer@wedplan.com / Customer1234  (customer)
 */

await connectMongo()

const users = db.collection("user")
const services = db.collection("service")

const accounts = [
  {
    name: "Ayesha Rahman",
    email: "admin@wedplan.com",
    password: "Admin1234",
    role: "admin",
    businessName: "WedPlan",
  },
  {
    name: "Rafi Ahmed",
    email: "vendor@wedplan.com",
    password: "Vendor1234",
    role: "vendor",
    businessName: "Lumière Wedding Studio",
    city: "Dhaka",
  },
  {
    name: "Nadia Karim",
    email: "studio@wedplan.com",
    password: "Studio1234",
    role: "vendor",
    businessName: "Rosewood Events",
    city: "Chattogram",
  },
  {
    name: "Tania Islam",
    email: "customer@wedplan.com",
    password: "Customer1234",
    role: "customer",
    city: "Dhaka",
  },
]

const ids = {}

for (const account of accounts) {
  const existing = await users.findOne({ email: account.email })
  if (existing) {
    ids[account.email] = String(existing._id)
    if (account.role === "admin") {
      await users.updateOne(
        { _id: existing._id },
        { $set: { role: "admin", premium: true, subscriptionPlan: "premium" } }
      )
    }
    continue
  }

  const result = await auth.api.signUpEmail({
    body: {
      name: account.name,
      email: account.email,
      password: account.password,
      role: account.role === "admin" ? "customer" : account.role,
      businessName: account.businessName,
      city: account.city,
    },
  })

  const id = String(result.user.id)
  ids[account.email] = id

  await users.updateOne(
    { _id: toObjectId(result.user.id) },
    {
      $set: {
        role: account.role,
        emailVerified: true,
        premium: account.role === "admin" || account.email === "studio@wedplan.com",
        subscriptionPlan:
          account.role === "admin" || account.email === "studio@wedplan.com"
            ? "premium"
            : "free",
        isBlocked: false,
      },
    }
  )

  console.log(`created ${account.email}`)
}

const vendorA = {
  id: ids["vendor@wedplan.com"],
  name: "Rafi Ahmed",
  email: "vendor@wedplan.com",
  business: "Lumière Wedding Studio",
}
const vendorB = {
  id: ids["studio@wedplan.com"],
  name: "Nadia Karim",
  email: "studio@wedplan.com",
  business: "Rosewood Events",
}

const seedServices = [
  {
    vendor: vendorA,
    serviceName: "Golden Hour Wedding Photography",
    category: "Photography & Videography",
    description:
      "Two photographers and a cinematographer documenting your day from the first detail to the last dance. Includes a 400+ image gallery, a cinematic highlight film, and a private online album.",
    price: 2400,
    location: "Dhaka",
    images: [
      "https://images.unsplash.com/photo-1519741497674-611481863552?auto=format&fit=crop&w=1400&q=80",
      "https://images.unsplash.com/photo-1511285560929-80b456fea0bc?auto=format&fit=crop&w=1400&q=80",
    ],
    status: "approved",
  },
  {
    vendor: vendorB,
    serviceName: "Garden Estate Wedding Venue",
    category: "Wedding Venues",
    description:
      "A secluded garden estate with a glasshouse reception hall, fairy-lit courtyard, bridal suite, and on-site coordinator. Capacity for 180 seated guests.",
    price: 5200,
    location: "Chattogram",
    images: [
      "https://images.unsplash.com/photo-1464366400600-7168b8af9bc3?auto=format&fit=crop&w=1400&q=80",
      "https://images.unsplash.com/photo-1519225421980-715cb0215aed?auto=format&fit=crop&w=1400&q=80",
    ],
    status: "approved",
  },
  {
    vendor: vendorA,
    serviceName: "Blush & Ivory Floral Design",
    category: "Decoration & Florist",
    description:
      "Full ceremony and reception styling: statement arch, aisle florals, tablescapes, candles, and a bridal bouquet built around your palette.",
    price: 1850,
    location: "Dhaka",
    images: [
      "https://images.unsplash.com/photo-1522673607200-164d1b6ce486?auto=format&fit=crop&w=1400&q=80",
      "https://images.unsplash.com/photo-1532712938310-34cb3982ef74?auto=format&fit=crop&w=1400&q=80",
    ],
    status: "approved",
  },
  {
    vendor: vendorB,
    serviceName: "Signature Seven-Course Wedding Menu",
    category: "Catering Services",
    description:
      "A seasonal tasting menu designed with your families, served plated by white-glove staff. Includes canapés, live stations, dessert table, and non-alcoholic pairings.",
    price: 3100,
    location: "Chattogram",
    images: [
      "https://images.unsplash.com/photo-1544078751-58fee2d8a03b?auto=format&fit=crop&w=1400&q=80",
      "https://images.unsplash.com/photo-1478146896981-b80fe463b330?auto=format&fit=crop&w=1400&q=80",
    ],
    status: "approved",
  },
  {
    vendor: vendorA,
    serviceName: "Bridal Makeup & Hair Atelier",
    category: "Makeup & Styling",
    description:
      "Trial session plus wedding-day makeup, hair styling, and touch-up artist. Luxury, long-wear products and a calm, unhurried morning.",
    price: 950,
    location: "Dhaka",
    images: [
      "https://images.unsplash.com/photo-1596704017254-9b121068fb31?auto=format&fit=crop&w=1400&q=80",
      "https://images.unsplash.com/photo-1522335789203-aabd1fc54bc9?auto=format&fit=crop&w=1400&q=80",
    ],
    status: "approved",
  },
  {
    vendor: vendorB,
    serviceName: "Heirloom Bridal Lehenga Collection",
    category: "Wedding Fashion",
    description:
      "Hand-embroidered bridal wear with private fittings. Choose from archive pieces or commission a bespoke lehenga with zardosi and pearl detailing.",
    price: 2750,
    location: "Chattogram",
    images: [
      "https://images.unsplash.com/photo-1594552072238-b8a33785b261?auto=format&fit=crop&w=1400&q=80",
      "https://images.unsplash.com/photo-1591604466107-ec97de577aff?auto=format&fit=crop&w=1400&q=80",
    ],
    status: "approved",
  },
  {
    vendor: vendorA,
    serviceName: "Cinematic Wedding Film",
    category: "Photography & Videography",
    description:
      "A story-led wedding film with drone coverage, dual-camera ceremony, and a three-minute highlight cut scored to your story.",
    price: 1600,
    location: "Dhaka",
    images: [
      "https://images.unsplash.com/photo-1529636798458-92182e662485?auto=format&fit=crop&w=1400&q=80",
      "https://images.unsplash.com/photo-1465495976277-4387d4b0b4c6?auto=format&fit=crop&w=1400&q=80",
    ],
    status: "approved",
  },
  {
    vendor: vendorB,
    serviceName: "Lakeside Sunset Ceremony",
    category: "Wedding Venues",
    description:
      "An intimate lakeside ceremony setting for up to 80 guests, with a timber pavilion, sunset sailboat entry, and dedicated event team.",
    price: 3800,
    location: "Sylhet",
    images: [
      "https://images.unsplash.com/photo-1465495976277-4387d4b0b4c6?auto=format&fit=crop&w=1400&q=80",
      "https://images.unsplash.com/photo-1519225421980-715cb0215aed?auto=format&fit=crop&w=1400&q=80",
    ],
    status: "approved",
  },
  {
    vendor: vendorA,
    serviceName: "Candlelit Reception Styling",
    category: "Decoration & Florist",
    description:
      "Warm, editorial reception styling with hanging installations, taper candles, linen draping, and a champagne-toned tablescape.",
    price: 1450,
    location: "Dhaka",
    images: [
      "https://images.unsplash.com/photo-1519225421980-715cb0215aed?auto=format&fit=crop&w=1400&q=80",
    ],
    status: "pending",
  },
  {
    vendor: vendorB,
    serviceName: "Pre-Wedding Couple Session",
    category: "Photography & Videography",
    description:
      "A relaxed two-hour couple session at a location of your choice, with 60 edited images delivered in a private gallery.",
    price: 650,
    location: "Cox's Bazar",
    images: [
      "https://images.unsplash.com/photo-1511285560929-80b456fea0bc?auto=format&fit=crop&w=1400&q=80",
    ],
    status: "rejected",
  },
]

const existingCount = await services.countDocuments({})
if (existingCount === 0) {
  const now = Date.now()
  const docs = seedServices.map((item, index) => ({
    vendorId: item.vendor.id,
    vendorName: item.vendor.name,
    vendorEmail: item.vendor.email,
    vendorImage: "",
    businessName: item.vendor.business,
    serviceName: item.serviceName,
    category: item.category,
    description: item.description,
    price: item.price,
    location: item.location,
    images: item.images,
    status: item.status,
    isActive: item.status === "approved",
    createdAt: new Date(now - index * 36 * 60 * 60 * 1000),
    updatedAt: new Date(now - index * 36 * 60 * 60 * 1000),
  }))
  await services.insertMany(docs)
  console.log(`seeded ${docs.length} services`)
} else {
  console.log(`services already present (${existingCount}); skipped seeding`)
}

console.log(`
✅ WedPlan demo data ready
   Admin    admin@wedplan.com    / Admin1234
   Vendor   vendor@wedplan.com   / Vendor1234
   Vendor   studio@wedplan.com   / Studio1234
   Customer customer@wedplan.com / Customer1234
`)

process.exit(0)
