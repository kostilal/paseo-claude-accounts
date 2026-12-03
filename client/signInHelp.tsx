import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { loginCodeRpc, loginLinkRpc } from "../shared/accounts.ts";
import type { Strings } from "../shared/i18n.ts";
import { typeScale } from "./typography.ts";
import { Banner, Button, RADIUS } from "./ui.tsx";

/** How long the link is looked for in the terminal. */
const LINK_WAIT_MS = 10 * 60_000;

/**
 * A sign-in that can be finished on another device. The login runs in a terminal on the Mac,
 * whose browser a phone cannot reach; Claude Code also prints a link for that case and then
 * waits for the code its page shows. This reads the link out of the terminal, opens it on the
 * device that pressed the button, and types the pasted code back into the terminal.
 */
export function SignInHelp({ theme, strings, terminal }: { theme: PluginTheme; strings: Strings; terminal: string }) {
  const askLink = useRpc(loginLinkRpc);
  const sendCode = useRpc(loginCodeRpc);
  const [typed, setTyped] = useState("");
  const [startedAt] = useState(Date.now);
  const { data } = useQuery({
    queryKey: ["accounts", "login-link", terminal],
    queryFn: () => askLink({ terminal }),
    // Asked until the terminal shows the link (it does not change after that), until the terminal
    // is gone, or for ten minutes at most.
    refetchInterval: (query) =>
      query.state.data?.url || query.state.data?.known === false || Date.now() - startedAt > LINK_WAIT_MS ? false : 2_000,
  });
  const url = data?.url ?? "";
  const send = useMutation({ mutationFn: (code: string) => sendCode({ terminal, code }) });

  const notice =
    data?.known === false
      ? { tone: "bad" as const, text: strings.signInTerminalGone }
      : send.isError
      ? { tone: "bad" as const, text: String(send.error) }
      : send.data?.code === "bad-code"
        ? { tone: "bad" as const, text: strings.signInCodeRefused }
        : send.data?.code === "unknown-terminal"
          ? { tone: "bad" as const, text: strings.signInTerminalGone }
          : send.data?.code === ""
            ? { tone: "info" as const, text: strings.signInCodeSent }
            : null;

  return (
    <View style={{ gap: 8 }}>
      <Text style={{ ...typeScale.meta, color: theme.colors.foregroundMuted }}>{strings.signInElsewhere}</Text>
      {url === "" ? (
        <Text style={{ ...typeScale.meta, color: theme.colors.foregroundMuted }}>{strings.signInWaitingLink}</Text>
      ) : (
        <>
          <Text selectable style={{ ...typeScale.meta, color: theme.colors.foreground }} numberOfLines={2}>
            {url}
          </Text>
          <View style={{ flexDirection: "row" }}>
            <Button theme={theme} label={strings.openSignInLink} icon="ExternalLink" variant="ghost" onPress={() => void openExternalUrl(url)} />
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <TextInput
              value={typed}
              onChangeText={setTyped}
              placeholder={strings.signInCodePlaceholder}
              placeholderTextColor={theme.colors.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              // Return sends it: the button beside the field may sit under the keyboard.
              returnKeyType="send"
              onSubmitEditing={() => {
                if (typed.trim() !== "" && !send.isPending) send.mutate(typed);
              }}
              style={{
                ...typeScale.body,
                flex: 1,
                color: theme.colors.foreground,
                minHeight: 40,
                paddingHorizontal: 10,
                borderRadius: RADIUS.control,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              }}
            />
            <Button
              theme={theme}
              label={strings.sendSignInCode}
              disabled={send.isPending || typed.trim() === ""}
              onPress={() => send.mutate(typed)}
            />
          </View>
        </>
      )}
      {notice !== null && <Banner theme={theme} tone={notice.tone} text={notice.text} />}
    </View>
  );
}
