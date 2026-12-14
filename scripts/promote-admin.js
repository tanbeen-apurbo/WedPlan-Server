import "dotenv/config"
import { connectMongo, db, findUserById, userIdOf } from "../db.js"

const email = process.argv[2]

if (!email) {
  console.error("Usage: npm run promote-admin -- you@example.com")
  process.exit(1)
}

await connectMongo()

const users = db.collection("user")
const user = await users.findOne({ email: email.toLowerCase() })

if (!user) {
  console.error(`No user found with email ${email}. Sign up first, then retry.`)
  process.exit(1)
}

await users.updateOne(
  { _id: user._id },
  {
    $set: {
      role: "admin",
      isBlocked: false,
      premium: true,
      subscriptionPlan: "premium",
      updatedAt: new Date(),
    },
  }
)

const fresh = await findUserById(userIdOf(user))
console.log(`✅ ${fresh.email} is now an admin (id: ${userIdOf(fresh)}).`)
process.exit(0)
