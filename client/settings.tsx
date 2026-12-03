import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { Text, View } from "react-native";
import { type DefaultProblem, defaultProblem, getDefaultRpc, refusalText, setDefaultRpc } from "../shared/defaults.ts";
import { type Strings, t } from "../shared/i18n.ts";
import { detectAppLocale } from "./locale.ts";
import { accountLabel } from "../shared/naming.ts";
import { AUTO } from "../shared/registry.ts";
import { type Preferences, defaultPreferences, preferences } from "../shared/settings.ts";
import { setPillsVisible } from "./pill.tsx";
import { typeScale } from "./typography.ts";
import { Banner } from "./ui.tsx";

/** The select's value for "no default"; account ids are slugs, never this. */
const NONE = "";

/** Minutes offered for the auto-refresh interval. */
const REFRESH_CHOICES = [5, 10, 15, 30, 60];

/** Settings → Plugins → Accounts: the language, whether the pill shows, and the account new
 *  chats open on (one account, or picked by allowance as each opens). */
export function AccountsSettings({ theme }: PluginSurfaceProps) {
  const state = useSettings(preferences);
  const values: Preferences = state.status === "ready" ? state.values : defaultPreferences;
  const strings: Strings = t(values.language === "auto" ? detectAppLocale() : values.language);
  const busy = state.status !== "ready" || state.saving;
  const ready = state.status === "ready";

  useEffect(() => {
    if (ready) setPillsVisible(values.showPill);
  }, [ready, values.showPill]);

  const askDefault = useRpc(getDefaultRpc);
  const saveDefault = useRpc(setDefaultRpc);
  // Plain state rather than a query: a settings screen is not promised the host's query client.
  const [current, setCurrent] = useState<Awaited<ReturnType<typeof askDefault>> | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<{ code: string; label: string }>({ code: "", label: "" });
  const reload = useCallback(
    () =>
      askDefault({ provider: "claude" }).then(
        (answer) => {
          setCurrent(answer);
          setLoadFailed(false);
        },
        () => setLoadFailed(true),
      ),
    [askDefault],
  );
  useEffect(() => {
    void reload();
  }, [reload]);

  const chosen = current?.account ?? NONE;
  const options = current?.options ?? [];
  const labelOf = (id: string) => accountLabel(options.find((option) => option.id === id)?.label ?? id, strings);
  const defaultChoices = [
    { label: strings.defaultSettingNone, value: NONE },
    { label: strings.defaultSettingAuto, value: AUTO },
    ...options.map((option) => ({ label: accountLabel(option.label, strings), value: option.id })),
    // A default that is no longer offered (the account was removed) still shows as what is set.
    ...(chosen !== NONE && chosen !== AUTO && !options.some((option) => option.id === chosen)
      ? [{ label: current?.label || chosen, value: chosen }]
      : []),
  ];
  const problem = current?.problem ?? "";
  const refreshChoice = (minutes: number) => ({ label: `${minutes} ${strings.unitMin}`, value: String(minutes) });
  const refreshChoices = [
    ...REFRESH_CHOICES.map(refreshChoice),
    // A value that is not offered (the file was edited by hand) still shows as what is set.
    ...(REFRESH_CHOICES.includes(values.refreshMinutes) ? [] : [refreshChoice(values.refreshMinutes)]),
  ];

  const choose = (account: string) => {
    setSaving(true);
    void saveDefault({ provider: "claude", account })
      .then(
        (result) => setRefused({ code: result.code, label: labelOf(account) }),
        () => setRefused({ code: "failed", label: "" }),
      )
      .finally(() => {
        setSaving(false);
        void reload();
      });
  };

  const save = (patch: Partial<Preferences>) => {
    if (state.status !== "ready") return;
    void state.save({ ...state.values, ...patch }, state.revision);
  };

  return (
    <View style={{ gap: 12 }}>
      <SettingsSection title={strings.settingsTitle}>
        <SettingsCard>
          <SettingsSelect
            label={strings.languageLabel}
            value={values.language}
            options={[
              { label: strings.languageAuto, value: "auto" },
              { label: "English", value: "en" },
              { label: "Русский", value: "ru" },
              { label: "Українська", value: "uk" },
            ]}
            disabled={busy}
            onValueChange={(language) => save({ language })}
          />
          <SettingsSwitch
            label={strings.showPill}
            hint={strings.showPillHint}
            value={values.showPill}
            disabled={busy}
            onValueChange={(showPill) => save({ showPill })}
          />
          <SettingsSwitch
            label={strings.settingsPulse}
            hint={strings.settingsPulseHint}
            value={values.pulse}
            disabled={busy}
            onValueChange={(pulse) => save({ pulse })}
          />
          <SettingsSelect
            label={strings.defaultSetting}
            hint={strings.defaultSettingHint}
            value={chosen}
            options={defaultChoices}
            disabled={current === null || saving}
            onValueChange={choose}
          />
          <SettingsSelect
            label={strings.autoPolicyLabel}
            hint={strings.autoPolicyHint}
            value={values.autoPolicy}
            options={[
              { label: strings.autoPolicyBurn, value: "burn-first" },
              { label: strings.autoPolicyRoom, value: "most-room" },
            ]}
            disabled={busy}
            onValueChange={(autoPolicy) => save({ autoPolicy })}
          />
          <SettingsSwitch
            label={strings.perWorkspaceLabel}
            hint={strings.perWorkspaceHint}
            value={values.oneAccountPerWorkspace}
            disabled={busy}
            onValueChange={(oneAccountPerWorkspace) => save({ oneAccountPerWorkspace })}
          />
          <SettingsSelect
            label={strings.refreshIntervalLabel}
            hint={strings.refreshIntervalHint}
            value={String(values.refreshMinutes)}
            options={refreshChoices}
            disabled={busy}
            onValueChange={(minutes) => save({ refreshMinutes: Number(minutes) })}
          />
        </SettingsCard>
      </SettingsSection>
      {current !== null && options.length === 0 && chosen === NONE ? (
        <Banner theme={theme} tone="warn" text={strings.defaultSettingEmpty} />
      ) : null}
      {problem !== "" ? (
        <Banner theme={theme} tone="bad" text={refusalText(strings, problem, { label: current?.label })} />
      ) : null}
      {loadFailed || refused.code === "failed" || refused.code === "registry-unreadable" || refused.code === "unsupported-provider" ? (
        <Banner theme={theme} tone="bad" text={strings.defaultSettingFailed} />
      ) : isProblem(refused.code) ? (
        <Banner theme={theme} tone="bad" text={refusalText(strings, refused.code, { label: refused.label })} />
      ) : null}
      {state.status === "error" || state.status === "invalid" ? (
        <Banner theme={theme} tone="bad" text={state.error} />
      ) : null}
      {state.saveError !== null && <Banner theme={theme} tone="bad" text={state.saveError} />}
      <Text style={{ ...typeScale.meta, color: theme.colors.foregroundMuted }}>{strings.settingsHint}</Text>
    </View>
  );
}

function isProblem(code: string): code is Exclude<DefaultProblem, ""> {
  return code !== "" && defaultProblem.safeParse(code).success;
}
