// The SurrealDB embedded engine is only loaded for mem:// / surrealkv:// URLs; keep the native module out of the bundle.
export default { serverExternalPackages: ["@surrealdb/node", "surrealdb"] };
