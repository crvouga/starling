/** Browser addresses name existing Threads and Resources; they introduce no additional app object. */
export interface WorkspaceLocation {
  readonly threadId: string | null;
  readonly resourceId: string | null;
  readonly view: "conversation" | "resources";
}

export function readWorkspaceLocation(url: URL): WorkspaceLocation {
  const id = (name: string, maxLength = 128) => {
    const value = url.searchParams.get(name);
    return value && value.length <= maxLength ? value : null;
  };
  const threadId = id("thread");
  const resourceId = threadId ? id("resource", 8192) : null;
  return { threadId, resourceId, view: threadId && (resourceId || url.searchParams.get("view") === "resources") ? "resources" : "conversation" };
}

export function workspaceUrl(base: string, location: WorkspaceLocation): string {
  const url = new URL(base);
  for (const key of ["thread", "resource", "view", "new"]) url.searchParams.delete(key);
  if (location.threadId) {
    url.searchParams.set("thread", location.threadId);
    if (location.view === "resources") {
      if (location.resourceId) url.searchParams.set("resource", location.resourceId);
      else url.searchParams.set("view", "resources");
    }
  } else url.searchParams.set("new", "1");
  return url.toString();
}
