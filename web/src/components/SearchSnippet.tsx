import type { MessageSearchHit } from "../api/types";

// 列表行下面那一小段命中的原文，关键词加底色。
function splitByTerms(text: string, terms: string[]): Array<{ text: string; hit: boolean }> {
  const usable = terms.filter(Boolean);
  if (!usable.length) return [{ text, hit: false }];
  const escaped = usable.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(${escaped.join("|")})`, "gi");
  return text
    .split(re)
    .filter(Boolean)
    .map((part) => ({ text: part, hit: usable.some((term) => term.toLowerCase() === part.toLowerCase()) }));
}

export function SearchSnippet({ hit, keyword }: { hit: MessageSearchHit; keyword: string }) {
  const terms = keyword.trim().split(/\s+/);
  const who = hit.role === "user" ? "你" : hit.role === "agent" ? "Agent" : "系统";
  return (
    <span className="search-snippet" title={hit.snippet}>
      <span className="search-snippet-who">
        {who}
        {hit.hits > 1 ? ` · ${hit.hits} 处` : ""}：
      </span>
      {splitByTerms(hit.snippet, terms).map((part, index) =>
        part.hit ? <mark key={index}>{part.text}</mark> : <span key={index}>{part.text}</span>,
      )}
    </span>
  );
}
