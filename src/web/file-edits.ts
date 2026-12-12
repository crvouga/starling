import { createContext, useContext, useEffect } from "react";

// Only mounted editors register here. Switching tabs keeps editors mounted.
export const EditingResource = createContext<string | null>(null);
const dirtyFiles = new Set<string>();

export function useFileEdits(dirty: boolean) {
  const id = useContext(EditingResource);
  useEffect(() => {
    if (!dirty || !id) return;
    dirtyFiles.add(id);
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => {
      dirtyFiles.delete(id);
      window.removeEventListener("beforeunload", warn);
    };
  }, [id, dirty]);
}

export function mayDiscardEdits(ids?: string[]) {
  const dirty = ids ? ids.some(id => dirtyFiles.has(id)) : dirtyFiles.size > 0;
  return !dirty || window.confirm("Discard unsaved file edits? Cancel to save a copy first.");
}
