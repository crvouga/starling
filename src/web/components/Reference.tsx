import { createContext, useContext } from "react";
import { Link2 } from "lucide-react";
import { Workspace, scopedReference, referenceTarget } from "../../domain/workspace.ts";
import { dragReference } from "../workspace-drag.ts";

export const ReferenceContext = createContext({
  workspace:new Workspace([]),
  open: (_reference:string) => {},
  insert: (_reference:string) => {},
});

export function Reference({token}:{token:string}) {
  const {workspace,open}=useContext(ReferenceContext);
  const node=workspace.resolve(token);
  const target=referenceTarget(token);
  const parent=target && workspace.resolve("@thread:"+target.threadId);
  if (!node && (!parent || target?.kind !== "message")) return <span>Unavailable reference</span>;
  const label=node?.type==="message" ? "Message · "+node.displayName : node?.displayName ?? "Message in "+parent?.displayName;
  return <button type="button" title={label} draggable onDragStart={event=>dragReference(event.dataTransfer,token)}
    onClick={()=>open(token)} className="inline-block max-w-60 truncate align-bottom font-medium underline underline-offset-2">{label}</button>;
}

export function MessageReference({threadId,id}:{threadId:string;id:string}) {
  const {insert}=useContext(ReferenceContext);
  const token=scopedReference("message",threadId,id);
  return <button type="button" draggable title="Drag or click to reference this message" aria-label="Reference message"
    className="inline-flex size-7 items-center justify-center rounded-lg text-muted hover:bg-default hover:text-foreground"
    onDragStart={event=>dragReference(event.dataTransfer,token)} onClick={()=>insert(token)}><Link2 className="size-3.5" /></button>;
}
