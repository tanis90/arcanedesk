import { createFakePage, type FakePage } from "../fake-page.js";

export interface FakeLobbyPageOptions {
  url?: string;
  auth?: boolean;
  service?: "stub" | "none";
}

const DEFAULT_LOBBY_URL = "https://arcanemap.com/user-files/compat/lobby.html";

export function fakeLobbyPage(options: FakeLobbyPageOptions = {}): FakePage {
  const url = options.url ?? DEFAULT_LOBBY_URL;
  const globals: Record<string, any> = {};
  if (options.auth !== false) {
    globals.__MT_AUTH__ = { access_token: "x" };
  }

  const page = createFakePage({ kind: "lobby", url, globals });

  if ((options.service ?? "stub") !== "none") {
    const service = {
      version: 6,
      protocolVersion: 6,
      getFileInput(): any {
        return page.globals.document.createElement("input");
      },
      async lobbyCampaignsList(): Promise<{ campaigns: unknown[] }> {
        return { campaigns: [] };
      },
      dispatch(action: string, args: unknown): unknown {
        return (this as any)[action](args);
      },
    };
    page.globals.__MT_LOBBY_SERVICE__ = service;
  }

  return page;
}