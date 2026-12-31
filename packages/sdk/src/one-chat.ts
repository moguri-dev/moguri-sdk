import { ClientError } from "../../client/src/index.ts";
import { oneChatEnabled, oneChatSuggestions, oneChatView, type GithubFeedItem, type GithubFeedProblem, type OneChatView } from "../../protocol/src/index.ts";
import type { MoguriSdk } from "./index.ts";

/** D151. One conversation that hands work to the right project. Experimental and off by default. */
export function createOneChatApi(sdk: MoguriSdk) {
  const snapshot = () => { const value = sdk.getState().snapshot; if (!value) throw new ClientError("offline", "Connect to Moguri first."); return value; };
  const open = async (): Promise<string> => {
    const { id } = await sdk.command({ type: "one_chat.open" });
    if (!id) throw new ClientError("one_chat_missing", "The single chat has no identity. Nothing was sent.");
    return id;
  };
  return {
    enabled: () => { const value = sdk.getState().snapshot; return Boolean(value && oneChatEnabled(value)); },
    /** Turning it on lets Moguri start work in any project without asking first, so say so before calling this. Turning it off keeps every chat. */
    setEnabled: async (enabled: boolean) => {
      const settings = sdk.settings.get();
      if (!settings) throw new ClientError("offline", "Connect to Moguri first.");
      return sdk.settings.update({ ...settings.values, experiments: { ...settings.values.experiments, oneChat: enabled } }, settings.revision);
    },
    open,
    view: (): OneChatView => oneChatView(snapshot()),
    suggestions: (limit?: number) => oneChatSuggestions(snapshot(), limit),
    /** Sends a message for Moguri to route. It is queued when an earlier one is still being routed. */
    send: async (text: string) => { const sessionId = await open(); await sdk.refresh(); return sdk.prompts.add(sessionId, text); },
    /** Open pull requests, dependency updates and security alerts of these projects (all by default, 20 at a time). `problems` names every list that could not be read. */
    inbox: async (projectIds: string[] = snapshot().projects.map((project) => project.id)) => {
      const items: GithubFeedItem[] = [], problems: GithubFeedProblem[] = [];
      for (let index = 0; index < projectIds.length; index += 20) { const page = await sdk.query({ type: "github.feed", projectIds: projectIds.slice(index, index + 20) }); items.push(...page.items); problems.push(...page.problems); }
      return { items, problems };
    },
    /** Answers one task directly, without routing. */
    reply: (sessionId: string, text: string) => {
      if (!snapshot().oneChat.tasks.some((task) => task.sessionId === sessionId)) throw new ClientError("one_chat_task", "Choose a task of the single chat.");
      return sdk.prompts.add(sessionId, text);
    },
  };
}
export type OneChatApi = ReturnType<typeof createOneChatApi>;
