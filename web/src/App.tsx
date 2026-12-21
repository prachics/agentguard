import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Api, ApiError, type Me } from "./api";
import { Layout } from "./components/Layout";
import { Activity } from "./pages/Activity";
import { Approvals } from "./pages/Approvals";
import { Overview } from "./pages/Overview";
import { SignIn } from "./pages/SignIn";
import { Tools } from "./pages/Tools";
import { SessionContext } from "./state";

/** The key lives in this tab only, and is gone when the tab closes. */
const KEY = "agentguard.admin-key";

export const PAGES = [
  { path: "/", label: "Overview" },
  { path: "/approvals", label: "Approvals" },
  { path: "/activity", label: "Activity" },
  { path: "/tools", label: "Tools" },
] as const;

function here() {
  return { path: location.pathname, query: new URLSearchParams(location.search) };
}

export function App() {
  const [key, setKey] = useState(() => sessionStorage.getItem(KEY) ?? "");
  const [me, setMe] = useState<Me | undefined>(undefined);
  const [checking, setChecking] = useState(Boolean(key));
  const [rejected, setRejected] = useState(false);
  const [where, setWhere] = useState(here);
  const [approvalsVersion, setApprovalsVersion] = useState(0);
  const [auditVersion, setAuditVersion] = useState(0);
  const [pinsVersion, setPinsVersion] = useState(0);
  const [live, setLive] = useState(false);
  const [message, setMessage] = useState("");
  const announced = useRef(0);

  const signOut = useCallback((wasRejected = false) => {
    sessionStorage.removeItem(KEY);
    setKey("");
    setMe(undefined);
    setRejected(wasRejected);
  }, []);
  const api = useMemo(() => (key ? new Api(key, "", () => signOut(true)) : undefined), [key, signOut]);

  const navigate = useCallback((to: string) => {
    if (to !== location.pathname + location.search) history.pushState(null, "", to);
    setWhere(here());
    window.scrollTo(0, 0);
  }, []);

  const announce = useCallback((text: string) => {
    // A changed string is what a live region reads; repeat messages get a counter.
    announced.current += 1;
    setMessage(`${text}${"\u200B".repeat(announced.current % 2)}`);
  }, []);

  useEffect(() => {
    const back = () => setWhere(here());
    addEventListener("popstate", back);
    return () => removeEventListener("popstate", back);
  }, []);

  // A key kept from earlier in this tab is checked again before it is used.
  useEffect(() => {
    if (!api || me) return;
    setChecking(true);
    api.me().then(setMe, () => signOut(true)).finally(() => setChecking(false));
  }, [api, me, signOut]);

  useEffect(() => {
    if (!api || !me) return;
    const bump = { approval: setApprovalsVersion, audit: setAuditVersion, pin: setPinsVersion };
    return api.events((change) => bump[change]((v) => v + 1), setLive);
  }, [api, me]);

  async function signIn(candidate: string): Promise<string | undefined> {
    try {
      const who = await new Api(candidate).me();
      sessionStorage.setItem(KEY, candidate);
      setKey(candidate);
      setMe(who);
      setRejected(false);
      // Something is waiting: that is what an approver came for.
      const pending = await new Api(candidate).approvals("pending").catch(() => []);
      if (location.pathname === "/" && pending.some((a) => Date.parse(a.expires_at) > Date.now())) {
        navigate("/approvals");
      }
      return undefined;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return "That key is not an admin key here. Check AGENTGUARD_ADMIN_KEYS: its role must be approver or auditor.";
      }
      return "Can't reach the admin API. Is the gateway running with --admin?";
    }
  }

  if (!api || !me) return <SignIn onSignIn={signIn} checking={checking} rejected={rejected} />;

  const page = PAGES.find((p) => p.path === where.path) ?? PAGES[0];
  return (
    <SessionContext.Provider value={{ api, me, approvalsVersion, auditVersion, pinsVersion, live,
      location: where, navigate, announce }}>
      <Layout current={page.path} onSignOut={() => signOut()}>
        {page.path === "/" && <Overview />}
        {page.path === "/approvals" && <Approvals />}
        {page.path === "/activity" && <Activity />}
        {page.path === "/tools" && <Tools />}
      </Layout>
      <div aria-live="polite" className="sr-only">{message}</div>
    </SessionContext.Provider>
  );
}
