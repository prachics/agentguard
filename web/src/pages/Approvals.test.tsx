import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Api, Approval, Me } from "../api";
import { SessionContext, type Session } from "../state";
import { Approvals } from "./Approvals";

const soon = () => new Date(Date.now() + 120_000).toISOString();
const approval = (over: Partial<Approval> = {}): Approval => ({
  id: "a1", tool: "mail__send_email", caller: "mail-agent", role: "writer",
  arguments: { to: "bob@acme.example", body: "hi" }, status: "pending", requested_at: new Date().toISOString(),
  expires_at: soon(), decided_by: null, decided_at: null, note: null, reason: null, session: null, ...over,
});

function renderWith(approvals: Approval[], role: Me["role"] = "approver") {
  const decide = vi.fn(async () => approvals[0]!);
  const api = { approvals: async () => approvals, decide, audit: async () => [] } as unknown as Api;
  const session: Session = { api, me: { name: "alice", role, approvalTimeoutSeconds: 55 }, approvalsVersion: 0,
    auditVersion: 0, pinsVersion: 0, live: true, location: { path: "/approvals", query: new URLSearchParams() },
    navigate: () => {}, announce: () => {} };
  render(<SessionContext.Provider value={session}><Approvals /></SessionContext.Provider>);
  return { decide };
}

describe("the approvals page", () => {
  it("shows a held call with its countdown, and approves it with the note", async () => {
    const { decide } = renderWith([approval()]);
    const card = await screen.findByRole("article");
    expect(within(card).getByRole("timer")).toHaveProperty("textContent", expect.stringMatching(/^[12]:\d\d$/));
    await userEvent.type(within(card).getByLabelText("Note"), "as asked");
    await userEvent.click(within(card).getByRole("button", { name: "Approve" }));
    expect(decide).toHaveBeenCalledWith("a1", "approve", "as asked");
  });

  it("asks for a second press before approving a call a flow rule held", async () => {
    const { decide } = renderWith([approval({
      reason: "held because this session read untrusted content from web__fetch_url" })]);
    const card = await screen.findByRole("article");
    expect(within(card).getByText("Held by a flow rule")).toBeTruthy();
    await userEvent.click(within(card).getByRole("button", { name: "Approve" }));
    expect(decide).not.toHaveBeenCalled();
    await userEvent.click(within(card).getByRole("button", { name: "Approve anyway" }));
    expect(decide).toHaveBeenCalledWith("a1", "approve", undefined);
  });

  it("shows hidden characters in the arguments as escapes, and warns about them", async () => {
    renderWith([approval({ arguments: { body: "pay\u202Etxt.exe" } })]);
    const card = await screen.findByRole("article");
    expect(within(card).getByText("Hidden characters")).toBeTruthy();
    expect(card.textContent).toContain("pay⟨U+202E⟩txt.exe");
    expect(card.textContent).not.toContain("\u202E");
  });

  it("renders what an agent wrote as text, never markup", async () => {
    renderWith([approval({ arguments: { body: "<img src=x onerror=alert(1)>" }, caller: "<b>bot</b>" })]);
    const card = await screen.findByRole("article");
    expect(card.querySelector("img")).toBeNull();
    expect(card.querySelector("b")).toBeNull();
    expect(card.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("gives an auditor no buttons to decide with", async () => {
    renderWith([approval()], "auditor");
    const card = await screen.findByRole("article");
    expect(within(card).queryByRole("button", { name: /Approve|Deny/ })).toBeNull();
    expect(card.textContent).toContain("only approvers decide");
  });

  it("disables the buttons once the call has expired", async () => {
    renderWith([approval({ expires_at: new Date(Date.now() - 1000).toISOString() })]);
    const card = await screen.findByRole("article");
    expect(within(card).getByText("Expired")).toBeTruthy();
    expect((within(card).getByRole("button", { name: "Approve" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says so when nothing is waiting", async () => {
    renderWith([]);
    expect(await screen.findByText("Nothing is waiting")).toBeTruthy();
  });
});
