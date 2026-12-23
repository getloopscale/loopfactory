/**
 * Text that came from an agent, a pull request or a repository, made safe to put in a public comment: no
 * mention notifies anybody, no HTML (the marker included) is read as such, and no markdown is live. Brackets
 * become parentheses, so an image, a link or a reference never forms, and the `//` of a URL and the `www.`
 * of an address are broken, so GitHub autolinks nothing and fetches nothing. `&` is escaped, so no character
 * entity is read; GitHub's own references (`#123`, `owner/repo#123`, `GH-123`, a commit hash) are broken; and
 * a run of three backticks or tildes is broken, so no code fence opens and takes the sections that follow.
 * Comments keep their 2,000 character cap. A length-checked issue body can keep the full escaped text.
 */
export const plain = (text: string, options?: { full: true }): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/@/g, '@\u200b')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .replace(/:\/\//g, ':\u200b//')
    .replace(/(www)\./gi, '$1\u200b.')
    .replace(/#(?=\d)/g, '#\u200b')
    .replace(/(gh-)(?=\d)/gi, '$1\u200b')
    .replace(/([0-9a-f]{6})(?=[0-9a-f])/gi, '$1\u200b')
    .replace(/(``|~~)(?=[`~])/g, '$1\u200b')
    .slice(0, options?.full ? undefined : 2_000)
