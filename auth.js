import "dotenv/config"
import { betterAuth } from "better-auth"
import {
  APIError,
  createAuthMiddleware,
  getOAuthState,
} from "better-auth/api"
import { mongodbAdapter } from "@better-auth/mongo-adapter"
import { bearer } from "better-auth/plugins"
import { z } from "zod"

import { connectMongo, db, findUserById, mongoClient, userIdOf } from "./db.js"

await connectMongo()

const clientUrls = (process.env.CLIENT_URLS || process.env.CLIENT_URL || "http://localhost:3000")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean)

const googleClientId = process.env.GOOGLE_CLIENT_ID
const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET

const isProduction = process.env.NODE_ENV === "production"

/**
 * Better Auth is mounted on this Express server (not Next.js). The frontend
 * talks to it through the auth client at NEXT_PUBLIC_API_URL.
 */
export const auth = betterAuth({
  appName: "WedPlan",
  baseURL: process.env.BETTER_AUTH_URL || "http://localhost:5000",
  basePath: "/api/auth",
  secret: process.env.BETTER_AUTH_SECRET,
  trustedOrigins: [
    ...clientUrls,
    process.env.BETTER_AUTH_URL || "http://localhost:5000",
  ],
  emailAndPassword: {
    enabled: true,
    autoSignIn: true,
    minPasswordLength: 6,
    maxPasswordLength: 128,
  },
  user: {
    additionalFields: {
      // `input: true` lets the signup form pick customer/vendor. The validator
      // intentionally excludes admin, so admin can never be self-assigned.
      role: {
        type: "string",
        required: false,
        defaultValue: "customer",
        input: true,
        validator: {
          input: z.enum(["customer", "vendor"]),
        },
      },
      isBlocked: {
        type: "boolean",
        required: false,
        defaultValue: false,
        input: false,
      },
      premium: {
        type: "boolean",
        required: false,
        defaultValue: false,
        input: false,
      },
      subscriptionPlan: {
        type: "string",
        required: false,
        defaultValue: "free",
        input: false,
      },
      subscriptionExpiresAt: {
        type: "date",
        required: false,
        input: false,
      },
      businessName: {
        type: "string",
        required: false,
        input: true,
      },
      phone: {
        type: "string",
        required: false,
        input: true,
      },
      bio: {
        type: "string",
        required: false,
        input: true,
      },
      city: {
        type: "string",
        required: false,
        input: true,
      },
    },
  },
  socialProviders:
    googleClientId && googleClientSecret
      ? {
          google: {
            clientId: googleClientId,
            clientSecret: googleClientSecret,
            prompt: "select_account",
          },
        }
      : {},
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== "/sign-up/email") return

      const body = ctx.body ?? {}
      const password = typeof body.password === "string" ? body.password : ""

      if (password.length < 6) {
        throw new APIError("BAD_REQUEST", {
          message: "Password must be at least 6 characters long.",
        })
      }
      if (!/[A-Z]/.test(password)) {
        throw new APIError("BAD_REQUEST", {
          message: "Password must include an uppercase letter.",
        })
      }
      if (!/[a-z]/.test(password)) {
        throw new APIError("BAD_REQUEST", {
          message: "Password must include a lowercase letter.",
        })
      }
    }),
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user, ctx) => {
          // Google signups carry the role through the OAuth state. Never let a
          // client force `admin`.
          if (ctx?.path === "/callback/:id") {
            const state = await getOAuthState()
            if (state?.role === "vendor" || state?.role === "customer") {
              return { data: { ...user, role: state.role } }
            }
          }

          return { data: user }
        },
      },
      update: {
        before: async (data, ctx) => {
          // Role, premium, and block status are server-owned. Reject attempts
          // to change them through the generic update-user endpoint.
          const guarded = ["role", "premium", "isBlocked", "subscriptionPlan"]
          const hasGuardedField = guarded.some((field) => field in data)

          if (!hasGuardedField) return { data }

          const userId = ctx?.context?.session?.user?.id
          const current = userId ? await findUserById(userId) : null

          return {
            data: {
              ...data,
              ...(current
                ? {
                    role: current.role,
                    premium: current.premium,
                    isBlocked: current.isBlocked,
                    subscriptionPlan: current.subscriptionPlan,
                  }
                : {}),
            },
          }
        },
      },
    },
    session: {
      create: {
        before: async (session) => {
          const user = await findUserById(session.userId)
          if (user?.isBlocked) {
            throw new APIError("FORBIDDEN", {
              message:
                "This account has been blocked. Contact the WedPlan team for help.",
            })
          }
          return { data: session }
        },
      },
    },
  },
  database: mongodbAdapter(db, {
    client: mongoClient,
  }),
  advanced: {
    useSecureCookies: isProduction,
    defaultCookieAttributes: {
      sameSite: isProduction ? "none" : "lax",
      secure: isProduction,
      httpOnly: true,
      path: "/",
    },
  },
  plugins: [bearer()],
})

export { db, userIdOf }
