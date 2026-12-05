// Inline "Use Credentials" section & searchable unified picker for Workflow Agent steps.
// Shows all Botkins Vault entries + live items from every configured & ready password manager
// (using direct mgr:<manager>:<vaultB64>:<itemB64> IDs), with inline Unlock for locked managers.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  KeyRound,
  LoaderCircle,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Unlock,
  X,
} from "lucide-react";
import type {
  PasswordManagerId,
  PasswordManagerStatus,
  Workflow,
  WorkflowCredentialAttachment,
  WorkflowCredentialChoice,
} from "./types";
import { workflowHasExternalTrigger } from "./workflowGraph";

const api = window.botkins;
const MAX_CREDENTIALS = 10;

export function credentialSourceLabel(source?: string): string {
  switch (source) {
    case "onepassword":
      return "1Password";
    case "bitwarden":
      return "Bitwarden";
    case "protonpass":
      return "Proton Pass";
    case "vault":
    default:
      return "Botkins Vault";
  }
}

function credentialKindLabel(kind?: string): string {
  switch (kind) {
    case "api-key":
      return "API key";
    case "login":
      return "Login";
    case "totp":
      return "2FA / TOTP";
    case "payment-card":
      return "Payment card";
    case "id-card":
      return "ID card";
    case "note":
      return "Note";
    default:
      return kind || "Credential";
  }
}

interface Props {
  workflow: Workflow;
  nodeId: string;
  credentials: WorkflowCredentialAttachment[];
  allowExternalCredentials: boolean;
  isOwner: boolean;
  autoOpen?: boolean;
  onAutoOpenHandled?: () => void;
  onChange: (patch: { credentials?: WorkflowCredentialAttachment[]; allowExternalCredentials?: boolean }) => void;
}

export function WorkflowCredentialsSection({
  workflow,
  nodeId,
  credentials,
  allowExternalCredentials,
  isOwner,
  autoOpen = false,
  onAutoOpenHandled,
  onChange,
}: Props) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [vaultLocked, setVaultLocked] = useState(false);
  const [items, setItems] = useState<WorkflowCredentialChoice[]>([]);
  const [managers, setManagers] = useState<PasswordManagerStatus[]>([]);
  const [unlockingId, setUnlockingId] = useState<PasswordManagerId | null>(null);
  const [unlockOpenId, setUnlockOpenId] = useState<PasswordManagerId | null>(null);
  const [unlockPassword, setUnlockPassword] = useState("");
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const loadChoices = useCallback(async (opts?: { refresh?: boolean }) => {
    if (!api.workflowCredentialChoices) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.workflowCredentialChoices({ refresh: opts?.refresh === true });
      setVaultLocked(Boolean(res?.locked));
      setItems(Array.isArray(res?.items) ? res.items : []);
      setManagers(Array.isArray(res?.managers) ? res.managers : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  // Auto-open picker when user picks "Use Credentials" from + Add step / Canvas palette.
  useEffect(() => {
    if (autoOpen && isOwner) {
      setPickerOpen(true);
      onAutoOpenHandled?.();
    }
  }, [autoOpen, isOwner, onAutoOpenHandled]);

  // Reset picker state when switching to a different node (unless autoOpen triggers).
  useEffect(() => {
    if (!autoOpen) {
      setPickerOpen(false);
      setQuery("");
      setUnlockOpenId(null);
      setUnlockPassword("");
      setUnlockError(null);
    }
  }, [nodeId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!pickerOpen) return;
    void loadChoices();
    const timer = setTimeout(() => searchInputRef.current?.focus(), 40);
    return () => clearTimeout(timer);
  }, [pickerOpen, loadChoices]);

  const attachedIds = useMemo(() => new Set(credentials.map((c) => c.id)), [credentials]);
  const hasExternalTrigger = useMemo(() => workflowHasExternalTrigger(workflow), [workflow]);

  const lockedManagers = useMemo(
    () =>
      managers.filter(
        (m) =>
          m.state === "locked" ||
          m.state === "signed-out" ||
          m.state === "expired",
      ),
    [managers],
  );

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => {
      const hay = [item.name, item.source, credentialSourceLabel(item.source), item.kind, item.username, item.website, item.reference]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [items, query]);

  const toggleItem = (choice: WorkflowCredentialChoice) => {
    if (!isOwner) return;
    if (attachedIds.has(choice.id)) {
      const next = credentials.filter((c) => c.id !== choice.id);
      onChange({
        credentials: next,
        ...(next.length === 0 ? { allowExternalCredentials: false } : {}),
      });
      return;
    }
    if (credentials.length >= MAX_CREDENTIALS) {
      setError(`You can attach up to ${MAX_CREDENTIALS} credentials per step.`);
      return;
    }
    setError(null);
    const next: WorkflowCredentialAttachment[] = [
      ...credentials,
      {
        id: choice.id,
        name: choice.name,
        source: choice.source || "vault",
        kind: choice.kind || "login",
      },
    ];
    onChange({ credentials: next });
  };

  const removeAttached = (id: string) => {
    const next = credentials.filter((c) => c.id !== id);
    onChange({
      credentials: next,
      ...(next.length === 0 ? { allowExternalCredentials: false } : {}),
    });
  };

  const handleUnlock = async (managerId: PasswordManagerId) => {
    if (!unlockPassword.trim()) {
      setUnlockError("Enter the master password.");
      return;
    }
    setUnlockingId(managerId);
    setUnlockError(null);
    const password = unlockPassword;
    try {
      await api.unlockPasswordManager(managerId, password);
      setUnlockPassword("");
      setUnlockOpenId(null);
      await loadChoices({ refresh: true });
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnlockingId(null);
    }
  };

  return (
    <div className="wf-subbox wf-cred-section">
      <div className="wf-subbox-head">
        <span className="wf-label wf-cred-label">
          <KeyRound size={12} aria-hidden="true" /> Use Credentials
        </span>
        {isOwner ? (
          <button
            type="button"
            className="wf-mini-btn"
            onClick={() => setPickerOpen((o) => !o)}
          >
            {pickerOpen ? <X size={12} /> : <Plus size={12} />}
            {pickerOpen ? "Done" : "Use Credentials"}
          </button>
        ) : (
          <span className="wf-hint">Owner only</span>
        )}
      </div>

      {/* Attached credential chips */}
      {credentials.length > 0 ? (
        <div className="wf-cred-chips">
          {credentials.map((cred) => (
            <span
              key={cred.id}
              className="wf-cred-chip"
              title={`${cred.name} (${credentialSourceLabel(cred.source)})${cred.destinations ? ` · only for ${cred.destinations.join(", ") || "nothing"}` : ""}`}
            >
              <KeyRound size={11} aria-hidden="true" />
              <span className="wf-cred-chip-name">{cred.name}</span>
              <span className="wf-cred-chip-src">{credentialSourceLabel(cred.source)}</span>
              {cred.destinations && <span className="wf-cred-chip-src">{cred.destinations.join(", ") || "no destination"}</span>}
              {isOwner && (
                <button
                  type="button"
                  className="wf-cred-chip-x"
                  aria-label={`Remove ${cred.name}`}
                  title="Remove credential"
                  onClick={() => removeAttached(cred.id)}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              )}
            </span>
          ))}
        </div>
      ) : (
        <p className="wf-hint">
          Attach saved logins, API keys, or cards so this step can fill any site or app your prompt names without URL pinning.
        </p>
      )}

      {/* External trigger warning & explicit opt-in */}
      {credentials.length > 0 && hasExternalTrigger && (
        <div className={"wf-cred-warn" + (allowExternalCredentials ? "" : " is-missing")} role="alert">
          <div className="wf-cred-warn-head">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>External trigger active</span>
          </div>
          <p className="wf-cred-warn-copy">
            This workflow can start from an external event (GitHub, webhook, or channel). Confirm you trust this step to use the attached credentials on externally triggered runs.
          </p>
          <label className="wf-cred-warn-check">
            <input
              type="checkbox"
              checked={allowExternalCredentials}
              disabled={!isOwner}
              onChange={(e) => onChange({ allowExternalCredentials: e.target.checked })}
            />
            <span>Allow credentials on external triggers</span>
          </label>
        </div>
      )}

      {/* Inline unified searchable picker */}
      {pickerOpen && isOwner && (
        <div className="wf-cred-picker">
          <div className="wf-cred-picker-head">
            <div className="wf-cred-search-wrap">
              <Search size={13} className="wf-cred-search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                className="wf-input wf-cred-search"
                placeholder="Search Vault, 1Password, Bitwarden, Proton Pass…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="icon-btn"
              title="Refresh credentials and password managers"
              aria-label="Refresh credentials"
              disabled={loading}
              onClick={() => void loadChoices({ refresh: true })}
            >
              {loading ? <LoaderCircle size={13} className="wf-spin" /> : <RefreshCw size={13} />}
            </button>
          </div>

          {error && (
            <div className="wf-cred-error" role="alert">
              <AlertTriangle size={12} aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          {(vaultLocked || lockedManagers.length > 0) && (
            <div className="wf-cred-locked-list">
              {vaultLocked && (
                <div className="wf-cred-locked-row">
                  <div className="wf-cred-locked-info">
                    <span>
                      <Lock size={12} aria-hidden="true" />
                      Botkins Vault is locked. Quit and reopen Botkins to unlock the keychain.
                    </span>
                  </div>
                </div>
              )}

              {/* Inline unlock rows for configured-but-locked managers */}
              {lockedManagers.map((m) => (
                <div key={m.id} className="wf-cred-locked-row">
                  <div className="wf-cred-locked-info">
                    <span>
                      <Lock size={12} aria-hidden="true" />
                      <span>
                        <strong>{m.name}</strong> is locked
                        {m.message ? ` · ${m.message}` : ""}
                      </span>
                    </span>
                    {m.canUnlock ? (
                      <button
                        type="button"
                        className="wf-mini-btn"
                        onClick={() => {
                          setUnlockOpenId((cur) => (cur === m.id ? null : m.id));
                          setUnlockPassword("");
                          setUnlockError(null);
                        }}
                      >
                        <Unlock size={11} aria-hidden="true" /> Unlock
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="wf-mini-btn"
                        disabled={loading}
                        onClick={() => void loadChoices({ refresh: true })}
                      >
                        <RefreshCw size={11} aria-hidden="true" /> Check again
                      </button>
                    )}
                  </div>
                  {unlockOpenId === m.id && m.canUnlock && (
                    <>
                      <div className="wf-cred-unlock-form">
                        <input
                          type="password"
                          className="wf-input"
                          placeholder={`${m.name} master password`}
                          value={unlockPassword}
                          onChange={(e) => setUnlockPassword(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void handleUnlock(m.id);
                            }
                          }}
                          autoComplete="off"
                        />
                        <button
                          type="button"
                          className="btn primary small"
                          disabled={unlockingId === m.id}
                          onClick={() => void handleUnlock(m.id)}
                        >
                          {unlockingId === m.id ? "Unlocking…" : "Unlock"}
                        </button>
                      </div>
                      {unlockError && <div className="wf-cred-unlock-err">{unlockError}</div>}
                    </>
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="wf-cred-list" role="listbox" aria-label="Available credentials">
            {loading && items.length === 0 ? (
              <div className="wf-cred-loading">
                <LoaderCircle size={13} className="wf-spin" /> Loading saved credentials…
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="wf-cred-none">
                {query.trim()
                  ? `No credentials match “${query.trim()}”.`
                  : "No credentials found in Botkins Vault or ready password managers."}
              </div>
            ) : (
              filteredItems.map((choice) => {
                const selected = attachedIds.has(choice.id);
                const sub = [choice.username, choice.website || choice.reference].filter(Boolean).join(" · ");
                return (
                  <button
                    key={choice.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={"wf-cred-row" + (selected ? " active" : "")}
                    onClick={() => toggleItem(choice)}
                  >
                    <span className="wf-cred-check" aria-hidden="true">
                      {selected && <Check size={11} />}
                    </span>
                    <span className="wf-cred-row-main">
                      <span className="wf-cred-row-title">
                        <strong>{choice.name}</strong>
                        <span className="wf-cred-row-badges">
                          <span className="wf-cred-chip-src">{credentialSourceLabel(choice.source)}</span>
                          <span className="wf-cred-chip-src">{credentialKindLabel(choice.kind)}</span>
                        </span>
                      </span>
                      {sub && <span className="wf-cred-row-sub">{sub}</span>}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
