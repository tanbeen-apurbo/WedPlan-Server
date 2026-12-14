import "dotenv/config"
import { MongoClient, ObjectId } from "mongodb"

/**
 * One reusable MongoClient for the whole process.
 *
 * The Mongo driver already pools connections internally, so the client is
 * created exactly once and reused across every request. On serverless hosts a
 * new process may be created per invocation; caching the client (and the
 * connect promise) on `globalThis` keeps those short-lived processes from
 * opening a fresh topology for every call, which is what caused
 * `MongoTopologyClosedError` after deploys.
 */
const uri = process.env.MONGODB_URI

if (!uri) {
  throw new Error("MONGODB_URI is missing. Add it to the server environment.")
}

const globalForMongo = globalThis

export const mongoClient =
  globalForMongo.__wedplanMongoClient ??
  new MongoClient(uri, {
    maxPoolSize: 10,
    minPoolSize: 1,
    serverSelectionTimeoutMS: 15000,
  })

globalForMongo.__wedplanMongoClient = mongoClient

export const db = mongoClient.db(process.env.MONGODB_DB || "wedplan")

/** Resolves once per process and is shared by Better Auth and the APIs. */
export function connectMongo() {
  if (!globalForMongo.__wedplanMongoConnectPromise) {
    globalForMongo.__wedplanMongoConnectPromise = mongoClient
      .connect()
      .then(() => {
        console.log("[mongo] connected")
        return mongoClient
      })
      .catch((error) => {
        globalForMongo.__wedplanMongoConnectPromise = undefined
        throw error
      })
  }

  return globalForMongo.__wedplanMongoConnectPromise
}

/** Accepts either a Mongo ObjectId, its hex string, or a raw id. */
export function toObjectId(value) {
  if (value instanceof ObjectId) return value
  if (typeof value === "string" && ObjectId.isValid(value)) {
    return new ObjectId(value)
  }
  return value
}

/** Finds a Better Auth user whatever `_id` representation the adapter stores. */
export async function findUserById(id) {
  if (id === undefined || id === null || id === "") return null
  const users = db.collection("user")

  const candidates = []
  if (id instanceof ObjectId) candidates.push(id)
  if (typeof id === "string" && ObjectId.isValid(id)) {
    candidates.push(new ObjectId(id))
  }
  candidates.push(id)
  if (typeof id === "string") candidates.push(String(id))

  for (const candidate of candidates) {
    const user = await users.findOne({ _id: candidate })
    if (user) return user
  }

  return null
}

export function userIdOf(user) {
  if (!user) return ""
  return String(user._id ?? user.id ?? "")
}
