import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { IAGENT_ORIGIN, type IagentRemoteAction, type IagentRemoteStatus, type IagentStatus } from "@pi-desktop/shared";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { Badge, Button, Field, Input, PasswordInput, SettingsToggle } from "../ui";
import { IagentImageModelRow } from "./IagentImageModelRow";

const errorLabel = { login: "loginError", account: "accountError", image: "imageSaveError" } as const;

export function IagentAccountCard() {
  const { t, i18n } = useTranslation();
  const imageSelection = useAppStore((state) => state.settings?.iagentImageGeneration);
  const hasCustomImage = useAppStore((state) => Boolean(state.settings?.imageGeneration));
  const [status, setStatus] = useState<IagentStatus>();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<keyof typeof errorLabel>();

  useEffect(() => {
    let subscribed = true;
    let receivedUpdate = false;
    const off = api.onIagentChanged((update) => {
      receivedUpdate = true;
      setStatus(update.status);
    });
    void api.iagentStatus().then((value) => {
      if (subscribed && !receivedUpdate) setStatus(value);
    }).catch(() => {
      if (subscribed && !receivedUpdate) setError("account");
    });
    return () => {
      subscribed = false;
      off();
    };
  }, []);

  async function run(action: () => Promise<void>, area: keyof typeof errorLabel) {
    setBusy(true);
    setError(undefined);
    try { await action(); }
    catch { setError(area); }
    finally { setBusy(false); }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    void run(async () => {
      if (challenge) {
        setStatus(await api.iagentConfirm(challenge, code));
        setChallenge(undefined);
        setCode("");
      } else {
        const result = await api.iagentLogin(email, password);
        if (result.requiresTwoFactor) setChallenge(result.challengeId);
        else setStatus(result.status);
      }
    }, "login").finally(() => setPassword(""));
  }

  const connected = status && status.sync !== "expired" && status.account;
  const modelCount = status?.groups.reduce((total, group) => total + group.models, 0) ?? 0;
  const lastSync = status?.syncedAt && new Intl.DateTimeFormat(i18n.resolvedLanguage, { timeStyle: "short" }).format(status.syncedAt);
  return (
    <SettingsCard title={t("settings.iagent.title")} caption={t("settings.iagent.caption")}>
      {connected ? (
        <>
          <SettingsRow title={connected.email} detail={
            [t(`settings.iagent.${status.sync}`), lastSync].filter(Boolean).join(" · ")
          }>
            <Button disabled={busy} onClick={() => void run(async () => setStatus(await api.iagentRefresh()), "account")}>
              {t("settings.iagent.refresh")}
            </Button>
            <Button disabled={busy} onClick={() => void run(async () => setStatus(await api.iagentLogout()), "account")}>
              {t("settings.iagent.disconnect")}
            </Button>
          </SettingsRow>
          <SettingsRow title={t("settings.iagent.chatModels")} detail={t("settings.iagent.catalogCount", { groups: status.groups.length, models: modelCount })}>
            {status.groups.length > 0 ? (
              <details>
                <summary>{t("settings.iagent.groups")}</summary>
                <ul>{status.groups.map((group) => <li key={group.id}>{group.name} · {group.models}</li>)}</ul>
              </details>
            ) : null}
          </SettingsRow>
          <IagentRemoteSettingsRows key={connected.id} ownerId={connected.id} accountBusy={busy} />
          <IagentImageModelRow
            status={status}
            selection={imageSelection}
            customImage={hasCustomImage}
            busy={busy}
            onSelect={(choice) => void run(async () => {
              const selection = await api.iagentSetImageModel(
                connected.id,
                choice && { groupId: choice.groupId, model: choice.model },
              );
              useAppStore.setState((state) => ({
                settings: state.settings && { ...state.settings, iagentImageGeneration: selection },
              }));
            }, "image")}
          />
        </>
      ) : (
        <form className="settings-stack p-4" onSubmit={submit}>
          {status?.sync === "expired" ? <p role="status">{t("settings.iagent.expired")}</p> : null}
          {challenge ? (
            <Field label={t("settings.iagent.code")}>
              <Input value={code} onChange={(event) => setCode(event.target.value)} disabled={busy}
                inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required />
            </Field>
          ) : (
            <>
              <Field label={t("settings.iagent.email")}>
                <Input value={email} onChange={(event) => setEmail(event.target.value)} disabled={busy}
                  type="email" autoComplete="username" required />
              </Field>
              <Field label={t("settings.iagent.password")}>
                <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy}
                  autoComplete="current-password" required showLabel={t("settings.iagent.showPassword")}
                  hideLabel={t("settings.iagent.hidePassword")} />
              </Field>
            </>
          )}
          <div className="flex gap-2">
            <Button type="submit" variant="primary" disabled={busy}>
              {t(challenge ? "settings.iagent.verify" : "settings.iagent.connect")}
            </Button>
            {!challenge ? (
              <Button type="button" disabled={busy}
                onClick={() => void run(async () => { await api.browserOpenExternal(IAGENT_ORIGIN); }, "account")}>
                {t("settings.iagent.register")}
              </Button>
            ) : null}
            {challenge ? <Button type="button" disabled={busy} onClick={() => {
              setChallenge(undefined);
              setCode("");
              setError(undefined);
            }}>{t("common.cancel")}</Button> : null}
          </div>
        </form>
      )}
      {error ? <p className="p-4" role="alert">{t(`settings.iagent.${errorLabel[error]}`)}</p> : null}
    </SettingsCard>
  );
}

function IagentRemoteSettingsRows({ ownerId, accountBusy }: { ownerId: number; accountBusy: boolean }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<IagentRemoteStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const revision = useRef(0);
  useEffect(() => {
    let subscribed = true;
    const first = revision.current;
    const off = api.onIagentRemoteChanged((update) => {
      if (update.ownerId !== ownerId) return;
      revision.current += 1;
      setStatus(update.status);
    });
    void api.iagentRemoteStatus().then((update) => {
      if (subscribed && revision.current === first && update?.ownerId === ownerId) setStatus(update.status);
    }).catch(() => { if (subscribed) setError(true); });
    return () => { subscribed = false; off(); };
  }, [ownerId]);

  async function change(action: IagentRemoteAction) {
    const before = revision.current;
    setBusy(true);
    setError(false);
    try {
      const next = await api.iagentRemoteAction(action);
      if (revision.current === before) setStatus(next);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  const disabled = busy || accountBusy || !status;
  const tray = window.piDesktop?.platform === "win32" || window.piDesktop?.platform === "linux";
  const tone = status?.state === "ready" ? "success"
    : status?.state === "error" || status?.state === "revoked" ? "warning" : "neutral";
  return (
    <>
      <SettingsRow title={t("settings.iagent.remote.title")} detail={t("settings.iagent.remote.disclosure")}>
        <SettingsToggle checked={status?.enabled ?? false} disabled={disabled}
          label={t("settings.iagent.remote.title")}
          onChange={() => void change({ kind: "enable", ownerId, enabled: !status?.enabled })} />
      </SettingsRow>
      <SettingsRow title={t("settings.iagent.remote.approvals")} detail={t("settings.iagent.remote.approvalsDetail")}>
        <SettingsToggle checked={status?.allowRemoteDesktopApprovals ?? true} disabled={disabled}
          label={t("settings.iagent.remote.approvals")}
          onChange={() => void change({ kind: "desktop-approvals", ownerId, allowed: !status?.allowRemoteDesktopApprovals })} />
      </SettingsRow>
      {(status?.enabled || status?.deviceId || status?.state === "revoked" || status?.cleanupPending) ? (
        <SettingsRow title={status.deviceName} detail={[
            status.deviceId,
            status.enabled && tray && t("settings.iagent.remote.tray"),
            status.cleanupPending && t("settings.iagent.remote.cleanup"),
          ].filter(Boolean).join(" · ")}>
            <Badge tone={tone}>{t(`settings.iagent.remote.states.${status.state}`)}</Badge>
            {status.enabled && (status.state === "error" || status.state === "reconnecting") || status.cleanupPending ? (
              <Button disabled={disabled} onClick={() => void change({ kind: "retry", ownerId })}>
                {t("settings.iagent.remote.retry")}
              </Button>
            ) : null}
            {status.deviceId || status.enabled ? (
              <Button disabled={disabled} onClick={() => void change({ kind: "disconnect", ownerId })}>
                {t("settings.iagent.remote.disconnect")}
              </Button>
            ) : null}
        </SettingsRow>
      ) : null}
      {error ? <p className="p-4" role="alert">{t("settings.iagent.remote.error")}</p> : null}
    </>
  );
}
