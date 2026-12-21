/** What every page of the console shares: the API, who is signed in, and a counter
 * per kind of change, which pages read to know when to fetch again. */
import { createContext, useContext } from "react";
import type { Api, Me } from "./api";

export interface Session {
  api: Api;
  me: Me;
  /** Each goes up by one when the event stream says that kind of thing changed. */
  approvalsVersion: number;
  auditVersion: number;
  pinsVersion: number;
  live: boolean;
  /** The path and its query, as the address bar shows them. */
  location: { path: string; query: URLSearchParams };
  navigate: (to: string) => void;
  /** Says something to screen readers, politely. */
  announce: (text: string) => void;
}

export const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession outside the signed-in console");
  return session;
}
