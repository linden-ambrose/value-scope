// Launch-date mechanism (M37 B9). The owner sets this ONE constant (ISO date, YYYY-MM-DD) at public launch.
// While null, the Privacy and Terms pages say they take effect on the (future) launch date. No date is invented.
export const PUBLICATION_DATE: string | null = null;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function formatPublicationDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const month = m === null ? undefined : MONTHS[Number(m[2]) - 1];
  return m === null || month === undefined ? iso : `${Number(m[3])} ${month} ${m[1]}`;
}

/** subject: "These terms" or "This policy". */
export function effectiveText(subject: string, date: string | null = PUBLICATION_DATE): string {
  return date === null
    ? `${subject} take${subject.toLowerCase().startsWith("this") ? "s" : ""} effect on the date ValueScope is publicly launched.`
    : `Effective ${formatPublicationDate(date)}.`;
}
