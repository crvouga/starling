import { useMemo, useState } from "react";
import { Button, Card, Chip, Input, Separator } from "@heroui/react";
import { CircleAlert, KeyRound, Plus, Server } from "lucide-react";
import {
  DEFAULT_ENDPOINT_CONTEXT_WINDOW_TOKENS,
  endpointHost,
  MAX_ENDPOINT_MODELS,
  type ModelEndpointView,
} from "../../domain/model-endpoints.ts";
import { getModelEndpoints } from "../../sync/queries.ts";
import { useQuery } from "../../sync/react.tsx";
import { api } from "../api.ts";

const NO_PARAMS: Record<string, never> = {};
const NO_ENDPOINTS: ModelEndpointView[] = [];

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatWhen(ms: number | null): string {
  if (!ms) return "never";
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

interface Draft {
  readonly id: string | null;
  name: string;
  baseUrl: string;
  apiKey: string;
  /** Editing only: true removes the saved key on save. */
  removeKey: boolean;
  models: string[];
  contextWindow: string;
}

function emptyDraft(): Draft {
  return { id: null, name: "", baseUrl: "", apiKey: "", removeKey: false, models: [], contextWindow: "" };
}

function draftFrom(endpoint: ModelEndpointView): Draft {
  return {
    id: endpoint.id,
    name: endpoint.name,
    baseUrl: endpoint.baseUrl,
    apiKey: "",
    removeKey: false,
    models: [...endpoint.models],
    contextWindow: String(endpoint.contextWindowTokens),
  };
}

/**
 * Settings → Models: the user's own OpenAI-compatible endpoints. Saving checks the endpoint with a
 * real streamed tool call and shows the endpoint's own error when it fails. Keys are write-only.
 */
export function ModelEndpointsPanel() {
  const endpoints = useQuery(getModelEndpoints, NO_PARAMS, NO_ENDPOINTS);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [offered, setOffered] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [manualModel, setManualModel] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [formInfo, setFormInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState<"discover" | "save" | null>(null);
  const [rowBusy, setRowBusy] = useState<string | null>(null);
  const [rowNotice, setRowNotice] = useState<{ id: string; text: string; failed: boolean } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const editing = draft?.id ? endpoints.find((e) => e.id === draft.id) ?? null : null;
  const hostChanged = editing !== null && draft !== null && endpointHost(editing.baseUrl) !== endpointHost(draft.baseUrl.trim() || editing.baseUrl);

  const visibleModels = useMemo(() => {
    const all = [...new Set([...(draft?.models ?? []), ...offered])];
    const q = filter.trim().toLowerCase();
    return (q ? all.filter((m) => m.toLowerCase().includes(q)) : all).slice(0, 200);
  }, [draft?.models, offered, filter]);

  const open = (next: Draft) => {
    setDraft(next);
    setOffered([]);
    setFilter("");
    setManualModel("");
    setFormError(null);
    setFormInfo(null);
  };

  const update = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));

  const keyForRequest = (): string | null | undefined => {
    if (!draft) return undefined;
    if (draft.removeKey) return null;
    if (draft.apiKey.trim()) return draft.apiKey.trim();
    // New endpoint without a key, or editing and keeping the saved key.
    return draft.id ? undefined : null;
  };

  const discover = async () => {
    if (!draft) return;
    setBusy("discover");
    setFormError(null);
    setFormInfo(null);
    try {
      const res = await api.discoverModelEndpointModels({
        baseUrl: draft.baseUrl,
        apiKey: keyForRequest(),
        endpointId: draft.id ?? undefined,
      });
      update({ baseUrl: res.baseUrl });
      setOffered(res.models);
      setFormInfo(
        res.listed
          ? `${res.models.length} model${res.models.length === 1 ? "" : "s"} available. Choose the ones to use.`
          : (res.message ?? "This endpoint does not list its models. Type the model names it serves."),
      );
    } catch (err) {
      setFormError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const toggleModel = (model: string) => {
    if (!draft) return;
    const has = draft.models.includes(model);
    if (!has && draft.models.length >= MAX_ENDPOINT_MODELS) {
      setFormError(`Choose at most ${MAX_ENDPOINT_MODELS} models.`);
      return;
    }
    update({ models: has ? draft.models.filter((m) => m !== model) : [...draft.models, model] });
  };

  const addManual = () => {
    const model = manualModel.trim();
    if (!model || !draft) return;
    if (/\s/.test(model)) {
      setFormError("Model names cannot contain spaces.");
      return;
    }
    if (!draft.models.includes(model)) toggleModel(model);
    setManualModel("");
  };

  const save = async () => {
    if (!draft) return;
    setFormError(null);
    setFormInfo(null);
    if (!draft.name.trim()) return setFormError("Enter a name.");
    if (!draft.baseUrl.trim()) return setFormError("Enter the base URL.");
    if (draft.models.length === 0) return setFormError("Choose at least one model.");
    if (hostChanged && !draft.apiKey.trim() && !draft.removeKey && editing?.hasApiKey) {
      return setFormError("The address changed. Enter the API key again so it is only sent to the new address.");
    }
    let contextWindowTokens: number | undefined;
    if (draft.contextWindow.trim()) {
      contextWindowTokens = Number(draft.contextWindow);
      if (!Number.isInteger(contextWindowTokens) || contextWindowTokens < 8_000) {
        return setFormError("The context window must be a whole number of at least 8000 tokens.");
      }
    }
    setBusy("save");
    try {
      const body = {
        name: draft.name.trim(),
        baseUrl: draft.baseUrl.trim(),
        models: draft.models,
        contextWindowTokens,
      };
      const apiKey = keyForRequest();
      const res = draft.id
        ? await api.updateModelEndpoint(draft.id, apiKey === undefined ? body : { ...body, apiKey })
        : await api.createModelEndpoint({ ...body, apiKey });
      setDraft(null);
      setRowNotice({
        id: res.endpoint.id,
        text:
          res.endpoint.lastCheckStatus === "warning"
            ? `Saved with a warning: ${res.endpoint.lastCheckMessage ?? ""}`
            : `Saved. ${res.endpoint.lastCheckMessage ?? ""}`.trim(),
        failed: res.endpoint.lastCheckStatus === "warning",
      });
    } catch (err) {
      setFormError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const test = async (endpoint: ModelEndpointView, model: string) => {
    setRowBusy(endpoint.id);
    setRowNotice(null);
    try {
      const res = await api.testModelEndpoint(endpoint.id, model);
      setRowNotice({ id: endpoint.id, text: res.check.message, failed: res.check.status !== "ok" });
    } catch (err) {
      setRowNotice({ id: endpoint.id, text: errorText(err), failed: true });
    } finally {
      setRowBusy(null);
    }
  };

  const remove = async (endpoint: ModelEndpointView) => {
    setRowBusy(endpoint.id);
    setRowNotice(null);
    try {
      await api.deleteModelEndpoint(endpoint.id);
      setConfirmDelete(null);
    } catch (err) {
      setRowNotice({ id: endpoint.id, text: errorText(err), failed: true });
    } finally {
      setRowBusy(null);
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">
        Connect any OpenAI-compatible API (it serves <code className="font-mono">/v1/chat/completions</code> with
        streaming and tool calling). Threads on these models send their conversation and tool results to that
        provider, bill your account there, and never fall back to Workers AI. Use an endpoint you are permitted to
        use: services that resell or proxy a consumer chat subscription usually break that provider's terms.
      </p>

      {endpoints.length === 0 && !draft && (
        <p className="text-xs text-muted">No endpoints yet. Threads use Workers AI until you add one.</p>
      )}

      {endpoints.length > 0 && (
        <ul aria-label="Model endpoints" className="space-y-2">
          {endpoints.map((endpoint) => (
            <li key={endpoint.id}>
              <Card variant="secondary">
                <Card.Content className="space-y-2 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <Server aria-hidden="true" className="size-4 shrink-0 text-muted" />
                      <span className="truncate text-xs font-semibold">{endpoint.name}</span>
                    </span>
                    <Chip
                      size="sm"
                      variant="soft"
                      color={
                        endpoint.lastCheckStatus === "ok"
                          ? "success"
                          : endpoint.lastCheckStatus === "failed"
                            ? "danger"
                            : endpoint.lastCheckStatus === "warning"
                              ? "warning"
                              : "default"
                      }
                    >
                      {endpoint.lastCheckStatus === "ok"
                        ? "Working"
                        : endpoint.lastCheckStatus === "failed"
                          ? "Failing"
                          : endpoint.lastCheckStatus === "warning"
                            ? "Check warning"
                            : "Unchecked"}
                    </Chip>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted">
                    <span className="truncate font-mono">{endpoint.baseUrl}</span>
                    <span className="inline-flex items-center gap-1">
                      <KeyRound aria-hidden="true" className="size-3" />
                      {endpoint.hasApiKey ? "Key saved" : "No key"}
                    </span>
                    <span>Checked {formatWhen(endpoint.lastCheckedAtMs)}</span>
                  </div>
                  {endpoint.lastCheckMessage && endpoint.lastCheckStatus !== "ok" && (
                    <p className="text-[11px] text-muted">{endpoint.lastCheckMessage}</p>
                  )}
                  <div className="flex flex-wrap gap-1.5">
                    {endpoint.models.map((model) => (
                      <Button
                        key={model}
                        size="sm"
                        variant="ghost"
                        isDisabled={rowBusy === endpoint.id}
                        onPress={() => void test(endpoint, model)}
                        aria-label={`Test ${model}`}
                        className="h-6 rounded-md bg-default px-2 font-mono text-[11px]"
                      >
                        {model}
                      </Button>
                    ))}
                  </div>
                  {rowNotice?.id === endpoint.id && (
                    <p role={rowNotice.failed ? "alert" : "status"} className={`text-[11px] ${rowNotice.failed ? "text-danger" : "text-foreground"}`}>
                      {rowNotice.text}
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      isDisabled={rowBusy === endpoint.id || endpoint.models.length === 0}
                      onPress={() => void test(endpoint, endpoint.models[0]!)}
                    >
                      {rowBusy === endpoint.id ? "Testing…" : "Test"}
                    </Button>
                    <Button size="sm" variant="secondary" isDisabled={rowBusy === endpoint.id} onPress={() => open(draftFrom(endpoint))}>
                      Edit
                    </Button>
                    {confirmDelete === endpoint.id ? (
                      <>
                        <Button size="sm" variant="danger" isDisabled={rowBusy === endpoint.id} onPress={() => void remove(endpoint)}>
                          Remove endpoint and key
                        </Button>
                        <Button size="sm" variant="ghost" onPress={() => setConfirmDelete(null)}>
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <Button size="sm" variant="danger-soft" isDisabled={rowBusy === endpoint.id} onPress={() => setConfirmDelete(endpoint.id)}>
                        Remove
                      </Button>
                    )}
                  </div>
                  {confirmDelete === endpoint.id && (
                    <p className="text-[11px] text-muted">
                      Threads that use this endpoint stop with a message asking you to choose another model.
                    </p>
                  )}
                </Card.Content>
              </Card>
            </li>
          ))}
        </ul>
      )}

      <Separator />

      {!draft ? (
        <Button size="sm" variant="primary" onPress={() => open(emptyDraft())} className="inline-flex items-center gap-1.5">
          <Plus className="size-3.5 shrink-0" />
          <span>Add endpoint</span>
        </Button>
      ) : (
        <form
          aria-label={draft.id ? "Edit model endpoint" : "Add model endpoint"}
          className="space-y-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <span className="text-xs font-semibold">{draft.id ? `Edit ${editing?.name ?? "endpoint"}` : "Add endpoint"}</span>
          <div className="space-y-1">
            <label htmlFor="endpoint-name" className="text-[11px] text-muted">Name</label>
            <Input id="endpoint-name" placeholder="e.g. OpenRouter" value={draft.name} onChange={(e) => update({ name: e.target.value })} fullWidth />
          </div>
          <div className="space-y-1">
            <label htmlFor="endpoint-url" className="text-[11px] text-muted">Base URL</label>
            <Input
              id="endpoint-url"
              placeholder="https://api.example.com/v1"
              inputMode="url"
              autoComplete="off"
              value={draft.baseUrl}
              onChange={(e) => update({ baseUrl: e.target.value })}
              fullWidth
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="endpoint-key" className="text-[11px] text-muted">API key</label>
            <Input
              id="endpoint-key"
              type="password"
              autoComplete="off"
              placeholder={editing?.hasApiKey && !hostChanged ? "Saved. Leave blank to keep it." : "Optional for endpoints without a key"}
              value={draft.apiKey}
              disabled={draft.removeKey}
              onChange={(e) => update({ apiKey: e.target.value })}
              fullWidth
            />
            {editing?.hasApiKey && (
              <label className="inline-flex items-center gap-1.5 text-[11px] text-muted">
                <input type="checkbox" checked={draft.removeKey} onChange={(e) => update({ removeKey: e.target.checked, apiKey: "" })} />
                Remove the saved key
              </label>
            )}
            <p className="text-[11px] text-muted">Stored encrypted. It is never shown again and is only sent to this address.</p>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-muted">
                Models ({draft.models.length} selected)
              </span>
              <Button size="sm" variant="secondary" isDisabled={busy !== null || !draft.baseUrl.trim()} onPress={() => void discover()}>
                {busy === "discover" ? "Loading…" : "Load models"}
              </Button>
            </div>
            {(offered.length > 0 || draft.models.length > 0) && (
              <>
                {offered.length > 12 && (
                  <Input aria-label="Filter models" placeholder="Filter models" value={filter} onChange={(e) => setFilter(e.target.value)} fullWidth />
                )}
                <ul aria-label="Available models" className="max-h-48 space-y-0.5 overflow-y-auto rounded-lg border border-border p-1.5">
                  {visibleModels.map((model) => (
                    <li key={model}>
                      <label className="flex items-center gap-2 rounded px-1 py-0.5 text-xs hover:bg-default">
                        <input type="checkbox" checked={draft.models.includes(model)} onChange={() => toggleModel(model)} />
                        <span className="truncate font-mono">{model}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </>
            )}
            <div className="flex items-center gap-2">
              <Input
                aria-label="Model name"
                placeholder="Or type a model name, e.g. gpt-4.1"
                value={manualModel}
                onChange={(e) => setManualModel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addManual();
                  }
                }}
                fullWidth
              />
              <Button size="sm" variant="secondary" isDisabled={!manualModel.trim()} onPress={addManual}>
                Add
              </Button>
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="endpoint-context" className="text-[11px] text-muted">Context window (tokens, optional)</label>
            <Input
              id="endpoint-context"
              type="number"
              inputMode="numeric"
              placeholder={String(DEFAULT_ENDPOINT_CONTEXT_WINDOW_TOKENS)}
              value={draft.contextWindow}
              onChange={(e) => update({ contextWindow: e.target.value })}
              fullWidth
            />
          </div>

          {formInfo && !formError && <p role="status" className="text-[11px] text-foreground">{formInfo}</p>}
          {formError && (
            <p role="alert" className="flex items-start gap-1.5 text-[11px] text-danger">
              <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <span>{formError}</span>
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" variant="primary" isDisabled={busy !== null}>
              {busy === "save" ? "Checking connection…" : draft.id ? "Save" : "Check and add"}
            </Button>
            <Button size="sm" variant="ghost" isDisabled={busy === "save"} onPress={() => setDraft(null)}>
              Cancel
            </Button>
          </div>
          <p className="text-[11px] text-muted">
            Saving sends one short streamed request with a tool call to the first new model, the same way threads use it.
          </p>
        </form>
      )}
    </div>
  );
}
