import { useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import type { IagentImageOption, IagentImageSelection, IagentStatus } from "@pi-desktop/shared";
import { SettingsRow } from "../../features/settings/primitives";
import { IconCheck, IconChevronDown, IconSearch } from "../icons";
import { cx, Input } from "../ui";
import { AnchoredMenu } from "./AnchoredMenu";

const rateFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 6 });
type ImageGroup = { id: number; name: string; rate?: number; options: IagentImageOption[] };

export function IagentImageModelRow({
  status, selection, customImage, busy, onSelect,
}: {
  status: IagentStatus;
  selection?: IagentImageSelection | null;
  customImage: boolean;
  busy: boolean;
  onSelect: (option: IagentImageOption | null) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [activeGroupId, setActiveGroupId] = useState<number>();
  const [query, setQuery] = useState("");
  const images = status.imageModels ?? [];
  const automatic = !selection || selection.accountId !== status.account?.id;
  const selected = automatic ? undefined : images.find(({ groupId, model }) =>
    groupId === selection.groupId && model === selection.model);
  const unavailable = !automatic && !selected;
  const effective = automatic ? status.image : selected;
  const detail = unavailable
    ? t("settings.iagent.imageUnavailable")
    : effective ? `${effective.group} · ${effective.model}` : t("settings.iagent.noImage");
  const title = t("settings.iagent.image");
  const autoLabel = t("settings.iagent.imageAuto");
  const autoDetail = status.image && `${status.image.group} · ${status.image.model}`;
  const triggerLabel = automatic ? autoLabel : detail;

  const searchable = images.length > 8;
  const search = searchable ? query.trim().toLocaleLowerCase() : "";
  const groups = new Map<number, ImageGroup>();
  for (const option of images) {
    if (search && !option.group.toLocaleLowerCase().includes(search) && !option.model.toLocaleLowerCase().includes(search)) continue;
    const group = groups.get(option.groupId);
    if (group) group.options.push(option);
    else groups.set(option.groupId, { id: option.groupId, name: option.group, rate: option.rate, options: [option] });
  }
  const visibleGroups = [...groups.values()];
  const activeGroup = visibleGroups.find(({ id }) => id === activeGroupId) ?? visibleGroups[0];
  const paneRows = Math.max(groups.size, ...visibleGroups.map(({ options }) => options.length));
  const choose = (option: IagentImageOption | null) => {
    setOpen(false);
    onSelect(option);
  };

  return (
    <SettingsRow title={title} detail={
      customImage ? `${detail} · ${t("settings.iagent.imageCustomOverride")}` : detail
    }>
      {images.length || unavailable ? (
        <AnchoredMenu
          className="settings-menu-select-anchor model-image-selector settings-model-select"
          menuClassName="settings-menu-select-menu settings-iagent-image-menu has-iagent"
          label={title}
          role="dialog"
          align="end"
          initialFocus={searchable ? "input" : "selected"}
          open={open}
          onClose={() => setOpen(false)}
          trigger={(ref) => (
            <button
              ref={ref}
              type="button"
              className="settings-menu-select-trigger"
              aria-haspopup="dialog"
              aria-expanded={open}
              aria-label={`${title} · ${triggerLabel}`}
              disabled={busy}
              onClick={() => {
                setActiveGroupId(selected?.groupId);
                setQuery("");
                setOpen(!open);
              }}
            >
              <span className="settings-menu-select-trigger-label" title={triggerLabel}>{triggerLabel}</span>
              <IconChevronDown size={14} aria-hidden />
            </button>
          )}
        >
          <button
            type="button"
            className="settings-menu-select-option"
            aria-pressed={automatic}
            disabled={busy}
            onClick={() => choose(null)}
          >
            <span className="settings-language-option-copy">
              <span className="settings-menu-select-option-label">{autoLabel}</span>
              {autoDetail ? <span className="settings-theme-option-hint" title={autoDetail}>{autoDetail}</span> : null}
            </span>
            {automatic ? <IconCheck size={14} className="settings-menu-select-check" aria-hidden /> : null}
          </button>
          {searchable ? (
            <div className="composer-model-search">
              <IconSearch size={14} aria-hidden />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("chat.searchModels")}
                aria-label={t("chat.searchModels")}
                autoComplete="off"
                disabled={busy}
              />
            </div>
          ) : null}
          {activeGroup ? (
            <div className="composer-model-body" data-rail style={{ "--model-pane-rows": paneRows } as CSSProperties}>
              <div className="composer-model-rail" role="group" aria-label={t("chat.modelSources")}>
                {visibleGroups.map(({ id, name, rate, options }) => {
                  const active = id === activeGroup.id;
                  const multiplier = rate === undefined ? undefined : t("chat.iagentGroupRate", { rate: rateFormat.format(rate) });
                  return (
                    <button
                      key={id}
                      type="button"
                      className={cx("composer-model-rail-item", active && "active")}
                      aria-pressed={active}
                      title={multiplier ? `${name} · ${multiplier}` : name}
                      disabled={busy}
                      onClick={() => setActiveGroupId(id)}
                    >
                      <span className="composer-model-rail-description">
                        <span className="composer-model-rail-label">{name}</span>
                        {multiplier ? <span className="composer-iagent-rate">{multiplier}</span> : null}
                      </span>
                      <span className="composer-model-rail-count">{options.length}</span>
                    </button>
                  );
                })}
              </div>
              <div key={activeGroup.id} className="composer-model-list" role="group" aria-label={activeGroup.name}>
                {activeGroup.options.map((option) => (
                  <button
                    key={option.model}
                    type="button"
                    className="settings-menu-select-option"
                    aria-pressed={option === selected}
                    title={option.model}
                    disabled={busy}
                    onClick={() => choose(option)}
                  >
                    <span className="settings-menu-select-option-label">{option.model}</span>
                    {option === selected ? <IconCheck size={14} className="settings-menu-select-check" aria-hidden /> : null}
                  </button>
                ))}
              </div>
            </div>
          ) : search ? <div className="composer-model-empty" role="status">{t("chat.noModelResults")}</div> : null}
        </AnchoredMenu>
      ) : null}
    </SettingsRow>
  );
}
