import { describe, it, expect, vi, beforeAll } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import ChatThread from "./ChatThread.jsx";
import { RateLimitError } from "../lib/rateLimit.js";

beforeAll(() => { Element.prototype.scrollIntoView = () => {}; }); // not in jsdom

const type = (t) => fireEvent.change(screen.getByPlaceholderText("Message…"), { target: { value: t } });
const send = () => fireEvent.click(screen.getByLabelText("Send"));

describe("ChatThread when the chat limit is hit", () => {
  it("says why and keeps the text when the send is refused up front", async () => {
    const onSend = vi.fn().mockRejectedValue(new RateLimitError(Date.now() + 600_000));
    render(<ChatThread meUid="me" onSend={onSend} />);
    type("see you at the trailhead"); send();
    expect(await screen.findByRole("alert")).toHaveTextContent(/120 chat messages an hour/);
    expect(screen.getByPlaceholderText("Message…")).toHaveValue("see you at the trailhead");
  });
  it("says why and restores the text when the server removes a sent message", async () => {
    let dropped;
    const onSend = vi.fn(async (_t, { onDropped }) => { dropped = onDropped; });
    render(<ChatThread meUid="me" onSend={onSend} />);
    type("on my way"); send();
    await waitFor(() => expect(screen.getByPlaceholderText("Message…")).toHaveValue(""));
    act(() => dropped(new RateLimitError(Date.now() + 600_000)));
    expect(await screen.findByRole("alert")).toHaveTextContent(/120 chat messages an hour/);
    expect(screen.getByPlaceholderText("Message…")).toHaveValue("on my way");
  });
  it("doesn't overwrite a new draft when restoring a removed message", async () => {
    let dropped;
    render(<ChatThread meUid="me" onSend={async (_t, o) => { dropped = o.onDropped; }} />);
    type("first"); send();
    await waitFor(() => expect(screen.getByPlaceholderText("Message…")).toHaveValue(""));
    type("second draft");
    act(() => dropped(new RateLimitError(null)));
    expect(await screen.findByRole("alert")).toHaveTextContent(/first/);
    expect(screen.getByPlaceholderText("Message…")).toHaveValue("second draft");
  });
  it("other send failures still show the connection message", async () => {
    render(<ChatThread meUid="me" onSend={vi.fn().mockRejectedValue(new Error("offline"))} />);
    type("hi"); send();
    expect(await screen.findByRole("alert")).toHaveTextContent(/Check your connection/);
  });
});
