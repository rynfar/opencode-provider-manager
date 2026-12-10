import { Rpc } from "@opencode/plugin/rpc";

export const PROVIDER_MANAGER_RPC_ID = "provider-manager";

const jsonObjectSchema = {
  type: "object",
  additionalProperties: true,
} as const;

export const ProviderManagerRpc = Rpc.define({
  id: PROVIDER_MANAGER_RPC_ID,
  methods: {
    getSnapshot: {
      input: {
        type: "object",
        properties: {
          refreshIfStale: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: jsonObjectSchema,
      errors: {
        internal: jsonObjectSchema,
      },
    },
    refresh: {
      input: {
        type: "object",
        properties: {
          provider: {
            type: "string",
            enum: ["anthropic", "openai", "antigravity"],
          },
          force: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: jsonObjectSchema,
      errors: {
        internal: jsonObjectSchema,
      },
    },
    reorder: {
      input: {
        type: "object",
        properties: {
          order: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
          },
          clearPin: { type: "boolean" },
        },
        required: ["order"],
        additionalProperties: false,
      },
      output: jsonObjectSchema,
      errors: {
        invalid_account: jsonObjectSchema,
        internal: jsonObjectSchema,
      },
    },
    promote: {
      input: {
        type: "object",
        properties: {
          account: { type: "string" },
          pin: { type: "boolean" },
        },
        required: ["account"],
        additionalProperties: false,
      },
      output: jsonObjectSchema,
      errors: {
        invalid_account: jsonObjectSchema,
        internal: jsonObjectSchema,
      },
    },
    unpin: {
      input: {
        type: "object",
        additionalProperties: false,
      },
      output: jsonObjectSchema,
      errors: {
        internal: jsonObjectSchema,
      },
    },
    setPolicy: {
      input: {
        type: "object",
        properties: {
          autoRotate: { type: "boolean" },
          autoReturnOnReset: { type: "boolean" },
          exhaustThresholdPercent: { type: "number", minimum: 50, maximum: 100 },
          warningThresholdPercent: { type: "number", minimum: 10, maximum: 99 },
          pollIntervalSeconds: { type: "number", minimum: 30, maximum: 3600 },
          pinnedClaudeAccount: {
            anyOf: [{ type: "string" }, { type: "null" }],
          },
        },
        additionalProperties: false,
      },
      output: jsonObjectSchema,
      errors: {
        invalid_policy: jsonObjectSchema,
        internal: jsonObjectSchema,
      },
    },
    getHistory: {
      input: {
        type: "object",
        properties: {
          limit: { type: "number", minimum: 1, maximum: 200 },
          provider: {
            type: "string",
            enum: ["anthropic", "openai", "antigravity"],
          },
        },
        additionalProperties: false,
      },
      output: jsonObjectSchema,
      errors: {
        internal: jsonObjectSchema,
      },
    },
  },
  events: {
    snapshot: {
      schema: jsonObjectSchema,
    },
  },
});