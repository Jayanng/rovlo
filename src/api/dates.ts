// Plain due-time words, in the merchant's own terms: today,
// tomorrow, a dated day, or how many days overdue.
export function dueWords(dueAt: string, now: Date = new Date()): string {
  const due = new Date(dueAt)
  const startOfToday = new Date(now)
  startOfToday.setHours(0, 0, 0, 0)
  const startOfDue = new Date(due)
  startOfDue.setHours(0, 0, 0, 0)
  const days = Math.round((startOfDue.getTime() - startOfToday.getTime()) / 86400000)
  if (days === 0) return 'Due today'
  if (days === 1) return 'Due tomorrow'
  if (days > 1) return `Due ${due.getDate()} ${due.toLocaleString('en-GB', { month: 'short' })}`
  if (days === -1) return 'Overdue by 1 day'
  return `Overdue by ${-days} days`
}

// Short date and time for rows: "9 Dec, 14:32".
export function shortDateTime(iso: string): string {
  const date = new Date(iso)
  const day = date.getDate()
  const month = date.toLocaleString('en-GB', { month: 'short' })
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${day} ${month}, ${hours}:${minutes}`
}
