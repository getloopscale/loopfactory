/** Hidden in the body of a request's issue: the submission it was opened for. */
export const requestMarker = (submissionId: string) => `<!-- aifactory:request:${submissionId} -->`

/** A description may quote another request. Only the unique final line identifies this write. */
export function requestMarked(body: string, submissionId: string) {
  const text = body.trimEnd()
  const marker = requestMarker(submissionId)
  return text.endsWith('\n' + marker) && text.indexOf(marker) === text.length - marker.length
}

const FINAL_MARKER = /\n<!-- aifactory:request:[^\n]* -->$/

/**
 * Appends a section to an issue body the factory edits. When the body ends with a request marker, the section goes
 * before it, so the marker stays the final line and a retry of the request still recognises its issue.
 */
export function appendToIssueBody(body: string, section: string) {
  const text = body.trimEnd()
  const marker = text.match(FINAL_MARKER)?.[0]
  const rest = marker ? text.slice(0, -marker.length).trimEnd() : text
  const joined = [rest, section].filter((p) => p !== '').join('\n\n')
  return marker ? joined + '\n\n' + marker.slice(1) : joined
}
