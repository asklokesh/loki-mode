// The GitHub App manifest: the one place that says what the App may do. Used by `bun run register` and quoted in the README.
// Permissions are exactly what opening one pull request needs. installation and installation_repositories events are delivered to every App
// without a subscription, so default_events stays empty.
export interface ManifestOptions { name: string; url: string; redirectUrl: string; isPublic: boolean }

export function manifest(o: ManifestOptions): Record<string, unknown> {
  return {
    name: o.name,
    url: o.url,
    description: "Opens one pull request in each repository you pick, adding the Loki verify workflow file. Reads no other code and stores nothing.",
    hook_attributes: { url: `${o.url.replace(/\/+$/, "")}/webhook`, active: true },
    redirect_url: o.redirectUrl,
    public: o.isPublic,
    default_permissions: { contents: "write", workflows: "write", pull_requests: "write", metadata: "read" },
    default_events: [],
  };
}
