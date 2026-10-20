// M36 contact form. Fails closed: the form is usable only after GET /api/contact says {available:true}, and "Message
// sent" is shown ONLY for a 202 whose body says accepted:true. Nothing is written to localStorage or sessionStorage;
// the text lives in component state only, and is kept in the fields whenever a message was not sent.
import { useEffect, useRef, useState } from "preact/hooks";
import type { ContactRequest } from "@valuescope/contracts";
import { useSite } from "../site/context";
import type { ApiOutcome } from "../types";

/** Limits mirror the Worker's validation (packages/contracts ContactRequest). Lengths are counted after trimming. */
export const CONTACT_LIMITS = { name: 100, email: 254, subjectMin: 1, subject: 150, messageMin: 10, message: 5000 } as const;
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>.]+(\.[^\s@,;<>.]+)+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const CRLF_RE = /[\r\n]/;

export const CONTACT_UNAVAILABLE = "The contact form is not available yet. Messages cannot be sent from this site at the moment.";
export const CONTACT_SENT = "Message sent. Thank you. Any reply will go to the email address you gave.";

type Field = "name" | "email" | "subject" | "message";
type Values = Record<Field, string>;
type Errors = Partial<Record<Field, string>>;
const FIELDS: readonly Field[] = ["name", "email", "subject", "message"];
const LABEL: Record<Field, string> = { name: "Name", email: "Email", subject: "Subject", message: "Message" };
const fid = (f: Field): string => `contact-${f}`;

export function validateContact(v: Values): Errors {
  const e: Errors = {};
  const name = v.name.trim();
  const email = v.email.trim();
  const subject = v.subject.trim();
  const message = v.message.trim();
  if (name.length > CONTACT_LIMITS.name) e.name = `Name must be ${CONTACT_LIMITS.name} characters or fewer.`;
  else if (CRLF_RE.test(name) || CONTROL_RE.test(name)) e.name = "Name contains characters that cannot be sent.";
  if (email.length === 0) e.email = "Enter your email address so we can reply.";
  else if (email.length > CONTACT_LIMITS.email) e.email = `Email must be ${CONTACT_LIMITS.email} characters or fewer.`;
  else if (!EMAIL_RE.test(email)) e.email = "Enter a single, complete email address.";
  if (subject.length < CONTACT_LIMITS.subjectMin) e.subject = "Enter a subject.";
  else if (subject.length > CONTACT_LIMITS.subject) e.subject = `Subject must be ${CONTACT_LIMITS.subject} characters or fewer.`;
  else if (CRLF_RE.test(subject) || CONTROL_RE.test(subject)) e.subject = "Subject must be a single line.";
  if (message.length < CONTACT_LIMITS.messageMin) e.message = `Message must be at least ${CONTACT_LIMITS.messageMin} characters.`;
  else if (message.length > CONTACT_LIMITS.message) e.message = `Message must be ${CONTACT_LIMITS.message} characters or fewer.`;
  else if (CONTROL_RE.test(message)) e.message = "Message contains characters that cannot be sent.";
  return e;
}

/** Maps server 400 details ({field, problem}) to field messages; unknown fields are left to the generic notice. */
function serverErrors(details: readonly { field: string; problem: string }[] | undefined): Errors {
  const e: Errors = {};
  for (const d of details ?? []) {
    if (!(FIELDS as readonly string[]).includes(d.field)) continue;
    const f = d.field as Field;
    const text = d.problem === "required" ? `${LABEL[f]} is required.`
      : d.problem === "too_long" ? `${LABEL[f]} is too long.`
      : d.problem === "too_short" ? `${LABEL[f]} is too short.`
      : d.problem === "malformed" ? "Enter a single, complete email address."
      : `${LABEL[f]} could not be accepted.`;
    if (e[f] === undefined) e[f] = text;
  }
  return e;
}

function notSentReason(o: ApiOutcome<unknown>): string {
  if (o.kind === "api_error") {
    if (o.status === 413) return "The message is too large to send.";
    if (o.status === 503) return "The contact form cannot deliver messages right now.";
    if (o.status === 400) return "Some details could not be accepted.";
    return "The server did not accept it.";
  }
  if (o.kind === "network_error") {
    if (o.reason === "timeout") return "The request took too long.";
    if (o.reason === "bad_response") return "ValueScope sent a response that could not be understood.";
    return "ValueScope could not be reached.";
  }
  return "Delivery was not confirmed.";
}

type Availability = "checking" | "available" | "unavailable";
type Outcome = { readonly kind: "idle" } | { readonly kind: "sent" } | { readonly kind: "not_sent"; readonly reason: string };

export function ContactForm() {
  const { client } = useSite();
  const [availability, setAvailability] = useState<Availability>("checking");
  const [values, setValues] = useState<Values>({ name: "", email: "", subject: "", message: "" });
  const [errors, setErrors] = useState<Errors>({});
  const [summaryShown, setSummaryShown] = useState(false);
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>({ kind: "idle" });
  const renderedAt = useRef(Date.now());
  const inFlight = useRef(false);
  const honeypot = useRef<HTMLInputElement | null>(null);
  const summaryRef = useRef<HTMLDivElement | null>(null);
  const resultRef = useRef<HTMLDivElement | null>(null);
  const [focusTick, setFocusTick] = useState<{ target: "summary" | "result"; n: number } | null>(null);

  useEffect(() => {
    if (client.getContactStatus === undefined) { setAvailability("unavailable"); return; }
    const ctl = new AbortController();
    void client.getContactStatus(ctl.signal).then((o) => {
      if (ctl.signal.aborted) return;
      setAvailability(o.kind === "ok" && o.status === 200 && o.body.available === true ? "available" : "unavailable");
    });
    return () => ctl.abort();
  }, [client]);

  useEffect(() => {
    if (focusTick === null) return;
    (focusTick.target === "summary" ? summaryRef : resultRef).current?.focus();
  }, [focusTick]);

  const usable = availability === "available" && client.sendContact !== undefined;

  function update(f: Field, value: string): void {
    setValues((v) => ({ ...v, [f]: value }));
  }

  async function onSubmit(ev: Event): Promise<void> {
    ev.preventDefault();
    if (!usable || inFlight.current || client.sendContact === undefined) return;
    const found = validateContact(values);
    setErrors(found);
    if (Object.keys(found).length > 0) {
      setSummaryShown(true);
      setFocusTick((t) => ({ target: "summary", n: (t?.n ?? 0) + 1 }));
      return;
    }
    setSummaryShown(false);
    inFlight.current = true;
    setSending(true);
    setOutcome({ kind: "idle" });
    const body: ContactRequest = {
      email: values.email.trim(), subject: values.subject.trim(), message: values.message.trim(),
      website: honeypot.current?.value ?? "", elapsedMs: Math.max(0, Date.now() - renderedAt.current),
    };
    const name = values.name.trim();
    if (name !== "") body.name = name;
    let o: ApiOutcome<unknown>;
    try {
      o = await client.sendContact(body);
    } catch {
      o = { kind: "network_error", reason: "offline" };
    }
    inFlight.current = false;
    setSending(false);
    if (o.kind === "ok" && o.status === 202 && (o.body as { accepted?: unknown }).accepted === true) {
      setOutcome({ kind: "sent" });
      setValues({ name: "", email: "", subject: "", message: "" });
      setFocusTick((t) => ({ target: "result", n: (t?.n ?? 0) + 1 }));
      return;
    }
    if (o.kind === "api_error" && o.status === 400) {
      const fieldErrors = serverErrors(o.error.details);
      if (Object.keys(fieldErrors).length > 0) {
        setErrors(fieldErrors);
        setSummaryShown(true);
      }
    }
    if (o.kind === "api_error" && o.status === 503) setAvailability("unavailable");
    setOutcome({ kind: "not_sent", reason: notSentReason(o) });
    setFocusTick((t) => ({ target: "result", n: (t?.n ?? 0) + 1 }));
  }

  if (outcome.kind === "sent") {
    return (
      <div class="callout contact-result contact-sent" role="status" tabIndex={-1} ref={resultRef}>
        <p><strong>{CONTACT_SENT}</strong></p>
      </div>
    );
  }

  const errorList = FIELDS.filter((f) => errors[f] !== undefined);
  const describedBy = (f: Field, extra?: string): string | undefined => {
    const ids = [extra, errors[f] !== undefined ? `${fid(f)}-error` : undefined].filter((x): x is string => x !== undefined);
    return ids.length > 0 ? ids.join(" ") : undefined;
  };
  const invalid = (f: Field): "true" | undefined => (errors[f] !== undefined ? "true" : undefined);
  const fieldError = (f: Field) => errors[f] === undefined ? null : <p class="field-error" id={`${fid(f)}-error`}>{errors[f]}</p>;
  const count = (f: "subject" | "message") => {
    const n = values[f].trim().length;
    const max = CONTACT_LIMITS[f];
    return <p class={`hint char-count${n > max ? " char-count-over" : ""}`} id={`${fid(f)}-count`} aria-live="polite">{`${n} of ${max} characters`}</p>;
  };

  return (
    <section class="contact-form-wrap" aria-labelledby="contact-form-title">
      <h2 id="contact-form-title">Send a message</h2>
      {availability === "checking" ? <p class="hint" role="status">Checking whether the contact form is available…</p> : null}
      {availability === "unavailable" && outcome.kind !== "not_sent" ? (
        <div class="callout callout-warn contact-unavailable" role="status"><p>{CONTACT_UNAVAILABLE}</p></div>
      ) : null}
      {outcome.kind === "not_sent" ? (
        <div class="callout callout-error contact-result contact-not-sent" role="alert" tabIndex={-1} ref={resultRef}>
          <p><strong>Your message was not sent.</strong> {outcome.reason} Your text is still in the form below{availability === "unavailable" ? ", but the contact form is not available at the moment" : " so you can try again"}.</p>
        </div>
      ) : null}
      {summaryShown && errorList.length > 0 ? (
        <div class="callout callout-error error-summary" role="alert" tabIndex={-1} ref={summaryRef} aria-labelledby="contact-error-title">
          <h3 id="contact-error-title">Please correct the following</h3>
          <ul>
            {errorList.map((f) => (
              <li key={f}>
                <a href={`#${fid(f)}`} onClick={(e) => { e.preventDefault(); document.getElementById(fid(f))?.focus(); }}>{errors[f]}</a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <form class="contact-form" noValidate onSubmit={(e) => void onSubmit(e)} aria-busy={sending ? "true" : "false"} aria-labelledby="contact-form-title">
        <fieldset disabled={!usable} class="contact-fieldset">
          <legend class="sr-only">Your message</legend>
          <div class="form-row">
            <label for={fid("name")}>Name <span class="hint">(optional)</span></label>
            <input id={fid("name")} name="name" type="text" class="text-input" autoComplete="name" value={values.name}
              aria-invalid={invalid("name")} aria-describedby={describedBy("name")}
              onInput={(e) => update("name", (e.currentTarget as HTMLInputElement).value)} />
            {fieldError("name")}
          </div>
          <div class="form-row">
            <label for={fid("email")}>Email <span class="hint">(required, so we can reply)</span></label>
            <input id={fid("email")} name="email" type="email" class="text-input" autoComplete="email" required inputMode="email"
              value={values.email} aria-required="true" aria-invalid={invalid("email")} aria-describedby={describedBy("email")}
              onInput={(e) => update("email", (e.currentTarget as HTMLInputElement).value)} />
            {fieldError("email")}
          </div>
          <div class="form-row">
            <label for={fid("subject")}>Subject <span class="hint">(required)</span></label>
            <input id={fid("subject")} name="subject" type="text" class="text-input" required value={values.subject}
              aria-required="true" aria-invalid={invalid("subject")} aria-describedby={describedBy("subject", `${fid("subject")}-count`)}
              onInput={(e) => update("subject", (e.currentTarget as HTMLInputElement).value)} />
            {count("subject")}
            {fieldError("subject")}
          </div>
          <div class="form-row">
            <label for={fid("message")}>Message <span class="hint">(required, at least {CONTACT_LIMITS.messageMin} characters)</span></label>
            <textarea id={fid("message")} name="message" class="text-input" rows={8} required value={values.message}
              aria-required="true" aria-invalid={invalid("message")} aria-describedby={describedBy("message", `${fid("message")}-count`)}
              onInput={(e) => update("message", (e.currentTarget as HTMLTextAreaElement).value)} />
            {count("message")}
            {fieldError("message")}
          </div>
          <div class="hp-field" aria-hidden="true">
            <label for="contact-website">Leave this field empty</label>
            <input id="contact-website" name="website" type="text" tabIndex={-1} autoComplete="off" ref={honeypot} />
          </div>
          <button type="submit" class="btn btn-primary" disabled={!usable || sending} aria-disabled={!usable || sending ? "true" : undefined}>
            {sending ? "Sending…" : "Send message"}
          </button>
        </fieldset>
      </form>
    </section>
  );
}
