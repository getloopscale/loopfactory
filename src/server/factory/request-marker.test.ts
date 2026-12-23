import { describe, expect, it } from 'vitest'
import { appendToIssueBody, requestMarked, requestMarker } from './request-marker'

describe('appendToIssueBody', () => {
  it('keeps the request marker as the final line, so a retry still recognises the issue', () => {
    const body = `Do it\n\n---\n_Requested from the aifactory business board._\n${requestMarker('s1')}\n`
    const once = appendToIssueBody(body, '## Acceptance\n\n- it works')
    const twice = appendToIssueBody(once, 'Blocked by #4')
    expect(requestMarked(twice, 's1')).toBe(true)
    expect(twice).toContain('- it works\n\nBlocked by #4\n\n' + requestMarker('s1'))
    expect(twice.split(requestMarker('s1'))).toHaveLength(2)
  })

  it('appends at the end of a body with no marker, or a marker that is not its last line', () => {
    expect(appendToIssueBody('Do it\n', 'Blocked by #4')).toBe('Do it\n\nBlocked by #4')
    expect(appendToIssueBody('', 'Blocked by #4')).toBe('Blocked by #4')
    const quoted = `${requestMarker('s1')}\nquoted`
    expect(appendToIssueBody(quoted, 'X')).toBe(`${quoted}\n\nX`)
  })
})
