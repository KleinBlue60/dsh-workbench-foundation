function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatEmphasis(text: string): string {
  let out = text
  // Bold (**...** and boundary-delimited __...__)
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/(^|[\s(])__([^_\n]+)__(?=[\s).,!?:;]|$)/g, '$1<strong>$2</strong>')
  // Italic (*...* and boundary-delimited _..._, avoiding snake_case identifiers)
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
  out = out.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>')
  return out
}

function renderInline(escaped: string): string {
  const inlineCodes: string[] = []
  const inlineLinks: string[] = []

  // 1. Extract inline code spans first (double+ backticks then single backticks) so * / _ / [ ] inside code are never touched.
  //    Placeholders deliberately contain NO '_' or '*' so surrounding _italic_ / __bold__ spans work cleanly!
  let out = escaped.replace(/(`{2,})([^\n]+?)\1/g, (_m, _ticks: string, code: string) => {
    const idx = inlineCodes.length
    const clean =
      code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') ? code.slice(1, -1) : code
    inlineCodes.push(`<code class="hc-inline-code">${clean}</code>`)
    return `\u0001HCICODE${idx}\u0001`
  })
  out = out.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = inlineCodes.length
    inlineCodes.push(`<code class="hc-inline-code">${code}</code>`)
    return `\u0001HCICODE${idx}\u0001`
  })

  // 2. Extract safe http/https links before emphasis so * / _ inside URLs are never corrupted
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
    (_m, label: string, url: string) => {
      const idx = inlineLinks.length
      inlineLinks.push(
        `<a href="${url}" target="_blank" rel="noopener noreferrer">${formatEmphasis(label)}</a>`,
      )
      return `\u0001HCILINK${idx}\u0001`
    },
  )

  // 3. Format bold & italic on remaining prose
  out = formatEmphasis(out)

  // 4. Restore links, then restore inline code spans last
  out = out.replace(/\u0001HCILINK(\d+)\u0001/g, (_m, idx: string) => inlineLinks[Number(idx)] ?? '')
  out = out.replace(/\u0001HCICODE(\d+)\u0001/g, (_m, idx: string) => inlineCodes[Number(idx)] ?? '')
  return out
}

function splitMarkdownTableRow(trimmedLine: string): string[] {
  const inner = trimmedLine.slice(1, -1)
  const cells: string[] = []
  let cur = ''
  let i = 0
  let backtickRun = 0

  while (i < inner.length) {
    const ch = inner[i]!
    if (ch === '\\' && i + 1 < inner.length && backtickRun === 0) {
      const next = inner[i + 1]!
      if (next === '|') {
        cur += '|'
        i += 2
        continue
      }
    }
    if (ch === '`') {
      let ticks = 1
      while (i + ticks < inner.length && inner[i + ticks] === '`') ticks += 1
      if (backtickRun === 0) {
        backtickRun = ticks
      } else if (ticks === backtickRun) {
        backtickRun = 0
      }
      cur += inner.slice(i, i + ticks)
      i += ticks
      continue
    }
    if (ch === '|' && backtickRun === 0) {
      cells.push(cur)
      cur = ''
      i += 1
      continue
    }
    cur += ch
    i += 1
  }
  cells.push(cur)
  return cells
}

const mdRenderCache = new Map<string, string>()
const MAX_MD_CACHE_ENTRIES = 24
const MAX_MD_CACHE_CHARS = 100_000

export function renderSafeMarkdown(markdown: string): string {
  if (!markdown) return ''
  if (markdown.length <= MAX_MD_CACHE_CHARS) {
    const cached = mdRenderCache.get(markdown)
    if (cached !== undefined) return cached
  }
  const norm = markdown.replace(/\r\n/g, '\n')

  // Extract fenced code blocks first (supporting 3+ backticks and 3+ tildes)
  const codeBlocks: string[] = []
  const placeholderText = norm.replace(
    /(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)\1/g,
    (_m, _fence: string, lang: string, code: string) => {
      const idx = codeBlocks.length
      const cleanLang = escapeHtml((lang || '').trim().split(/\s+/)[0] || 'text')
      const cleanCode = escapeHtml(code.replace(/\n$/, ''))
      const html = [
        `<div class="hc-code-block" data-collapsed="false">`,
        `<div class="hc-code-head">`,
        `<span class="hc-code-lang">${cleanLang}</span>`,
        `<div class="hc-code-actions">`,
        `<button type="button" class="hc-code-btn" data-hc-action="copy-code">复制</button>`,
        `<button type="button" class="hc-code-btn" data-hc-action="toggle-code">折叠</button>`,
        `</div></div>`,
        `<pre class="hc-code-pre"><code>${cleanCode}</code></pre>`,
        `</div>`,
      ].join('')
      codeBlocks.push(html)
      return `\u0000HCCODEBLOCK${idx}\u0000`
    },
  )

  const lines = placeholderText.split('\n')
  const htmlParts: string[] = []
  let inUl = false
  let inOl = false
  let inTable = false
  let tableRows: string[][] = []

  const closeLists = () => {
    if (inUl) {
      htmlParts.push('</ul>')
      inUl = false
    }
    if (inOl) {
      htmlParts.push('</ol>')
      inOl = false
    }
  }

  const flushTable = () => {
    if (!inTable || !tableRows.length) {
      inTable = false
      tableRows = []
      return
    }
    const [head, maybeSep, ...body] = tableRows
    const hasSep = maybeSep && maybeSep.every((cell) => /^:?-{2,}:?$/.test(cell.trim()))
    const rows = hasSep ? body : tableRows.slice(1)
    htmlParts.push('<div class="hc-table-wrap"><table class="hc-md-table"><thead><tr>')
    for (const cell of head!) {
      htmlParts.push(`<th>${renderInline(escapeHtml(cell.trim()))}</th>`)
    }
    htmlParts.push('</tr></thead><tbody>')
    for (const r of rows) {
      htmlParts.push('<tr>')
      for (const cell of r) {
        htmlParts.push(`<td>${renderInline(escapeHtml(cell.trim()))}</td>`)
      }
      htmlParts.push('</tr>')
    }
    htmlParts.push('</tbody></table></div>')
    inTable = false
    tableRows = []
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    const codeMatch = /^\u0000HCCODEBLOCK(\d+)\u0000$/.exec(trimmed)
    if (codeMatch) {
      closeLists()
      flushTable()
      htmlParts.push(codeBlocks[Number(codeMatch[1])] ?? '')
      continue
    }

    if (!trimmed) {
      closeLists()
      flushTable()
      continue
    }

    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      closeLists()
      inTable = true
      const cells = splitMarkdownTableRow(trimmed)
      tableRows.push(cells)
      continue
    } else if (inTable) {
      flushTable()
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(trimmed)
    if (heading) {
      closeLists()
      const level = heading[1]!.length
      htmlParts.push(`<h${level} class="hc-md-h">${renderInline(escapeHtml(heading[2]!))}</h${level}>`)
      continue
    }

    if (/^[-*_]{3,}$/.test(trimmed)) {
      closeLists()
      htmlParts.push('<hr class="hc-md-hr" />')
      continue
    }

    if (trimmed.startsWith('> ')) {
      closeLists()
      htmlParts.push(`<blockquote class="hc-md-quote">${renderInline(escapeHtml(trimmed.slice(2)))}</blockquote>`)
      continue
    }

    const ulMatch = /^[-*+]\s+(.*)$/.exec(trimmed)
    if (ulMatch) {
      if (inOl) {
        htmlParts.push('</ol>')
        inOl = false
      }
      if (!inUl) {
        htmlParts.push('<ul class="hc-md-list">')
        inUl = true
      }
      htmlParts.push(`<li>${renderInline(escapeHtml(ulMatch[1]!))}</li>`)
      continue
    }

    const olMatch = /^\d+\.\s+(.*)$/.exec(trimmed)
    if (olMatch) {
      if (inUl) {
        htmlParts.push('</ul>')
        inUl = false
      }
      if (!inOl) {
        htmlParts.push('<ol class="hc-md-list">')
        inOl = true
      }
      htmlParts.push(`<li>${renderInline(escapeHtml(olMatch[1]!))}</li>`)
      continue
    }

    closeLists()
    htmlParts.push(`<p class="hc-md-p">${renderInline(escapeHtml(rawLine))}</p>`)
  }

  closeLists()
  flushTable()
  const rendered = htmlParts.join('\n')
  if (markdown.length <= MAX_MD_CACHE_CHARS) {
    if (mdRenderCache.size >= MAX_MD_CACHE_ENTRIES) {
      const oldest = mdRenderCache.keys().next().value
      if (oldest !== undefined) mdRenderCache.delete(oldest)
    }
    mdRenderCache.set(markdown, rendered)
  }
  return rendered
}

export function handleMarkdownActionClick(event: MouseEvent) {
  const target = event.target as HTMLElement | null
  const btn = target?.closest<HTMLButtonElement>('[data-hc-action]')
  if (!btn) return
  const action = btn.dataset.hcAction
  const block = btn.closest<HTMLElement>('.hc-code-block')
  if (!block) return

  if (action === 'toggle-code') {
    const collapsed = block.dataset.collapsed === 'true'
    block.dataset.collapsed = collapsed ? 'false' : 'true'
    btn.textContent = collapsed ? '折叠' : '展开'
  } else if (action === 'copy-code') {
    const codeEl = block.querySelector('pre code')
    const text = codeEl?.textContent ?? ''
    void navigator.clipboard?.writeText(text).then(() => {
      const old = btn.textContent
      btn.textContent = '已复制'
      setTimeout(() => {
        btn.textContent = old || '复制'
      }, 1200)
    })
  }
}
