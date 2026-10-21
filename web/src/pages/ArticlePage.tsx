// One template for every Learn article (typed data in src/learn/articles), plus the topic-grouped /learn index.
import type { ComponentChildren } from "preact";
import { Link } from "../site/router";
import { ARTICLES, TOPICS, articlePath, getArticle, type Article } from "../learn/index";
import type { Block, Inline } from "../learn/types";
import { NotFoundPage } from "./ContentPages";
import { Breadcrumbs, DraftStatus, longDate } from "../site/editorial";

export function InlineText({ text }: { text: Inline }) {
  if (typeof text === "string") return <>{text}</>;
  return (
    <>
      {text.map((s, i) => {
        if (typeof s === "string") return s;
        if ("href" in s) return <Link key={i} href={s.href}>{s.text}</Link>;
        return <strong key={i}>{s.strong}</strong>;
      })}
    </>
  );
}

function BlockView({ block }: { block: Block }): ComponentChildren {
  switch (block.kind) {
    case "p": return <p><InlineText text={block.text} /></p>;
    case "h3": return <h3 id={block.id}>{block.text}</h3>;
    case "ul": return <ul>{block.items.map((t, i) => <li key={i}><InlineText text={t} /></li>)}</ul>;
    case "ol": return <ol>{block.items.map((t, i) => <li key={i}><InlineText text={t} /></li>)}</ol>;
    case "note": return <p class="callout"><InlineText text={block.text} /></p>;
    case "review": return <p class="review-flag"><strong>{`[REVIEW: ${block.text}]`}</strong></p>;
    case "example":
      return (
        <aside class="worked-example" aria-label={`Worked example: ${block.title}`}>
          <p class="example-kicker">Worked example (hypothetical numbers)</p>
          <p class="example-title"><strong>{block.title}</strong></p>
          <ol>{block.steps.map((t, i) => <li key={i}><InlineText text={t} /></li>)}</ol>
          {block.result !== undefined ? <p class="example-result"><InlineText text={block.result} /></p> : null}
        </aside>
      );
    case "table":
      return (
        <div class="table-wrap prose-table" role="region" aria-label={block.caption} tabIndex={0}>
          <table>
            <caption>{block.caption}</caption>
            <thead><tr>{block.head.map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead>
            <tbody>{block.rows.map((r, i) => <tr key={i}>{r.map((c, j) => (j === 0 ? <th key={j} scope="row">{c}</th> : <td key={j}>{c}</td>))}</tr>)}</tbody>
          </table>
        </div>
      );
  }
}

export function ArticleView({ article: a }: { article: Article }) {
  const topic = TOPICS.find((t) => t.id === a.topic);
  return (
    <article class="article" aria-labelledby="article-title">
      <Breadcrumbs trail={[{ href: "/", text: "Home" }, { href: "/learn", text: "Learn" }, { text: a.title }]} />
      <header class="article-head">
        {topic !== undefined ? <p class="article-topic">{topic.title}</p> : null}
        <h1 id="article-title" class="page-title" tabIndex={-1}>{a.title}</h1>
        <p class="lead">{a.lead}</p>
        <p class="article-updated">Last revised <time dateTime={a.updated}>{longDate(a.updated)}</time></p>
      </header>
      <nav class="toc" aria-labelledby="toc-title">
        <h2 id="toc-title" class="toc-title">Contents</h2>
        <ol>
          {a.sections.map((s) => <li key={s.id}><a href={`#${s.id}`}>{s.title}</a></li>)}
          <li><a href="#sources">Sources</a></li>
        </ol>
      </nav>
      {a.sections.map((s) => (
        <section key={s.id} aria-labelledby={s.id}>
          <h2 id={s.id}>{s.title}</h2>
          {s.blocks.map((b, i) => <BlockView key={i} block={b} />)}
        </section>
      ))}
      <p class="callout callout-quiet article-disclaimer">
        This article explains labels and arithmetic for general information. It is not medical, nutritional or purchasing advice, and a ratio is not a recommendation.
      </p>
      <section aria-labelledby="sources">
        <h2 id="sources">Sources</h2>
        <ul class="sources">
          {a.sources.map((s) => (
            <li key={s.url}>
              {`${s.publisher}, `}<a href={s.url} rel="noopener noreferrer">{s.title}</a>{". Accessed 20 October 2026."}
            </li>
          ))}
        </ul>
      </section>
      <section aria-labelledby="related">
        <h2 id="related">Related</h2>
        <ul class="related-links">
          {a.related.map((r) => <li key={r.href}><Link href={r.href}>{r.text}</Link></li>)}
        </ul>
      </section>
    </article>
  );
}

export function ArticlePage({ slug }: { slug: string }) {
  const a = getArticle(slug);
  return a === undefined ? <NotFoundPage /> : <ArticleView article={a} />;
}

export function LearnIndexPage() {
  return (
    <div class="learn-index">
      <Breadcrumbs trail={[{ href: "/", text: "Home" }, { text: "Learn" }]} />
      <h1 class="page-title" tabIndex={-1}>Learn about nutrient ratios</h1>
      <p class="lead">Plain-language guides to reading Nutrition Facts and Supplement Facts labels, the arithmetic behind ratios, and how ValueScope turns label photos into rankings.</p>
      <DraftStatus updated="2026-10-20" />
      <p class="muted">These guides explain labels and maths. They are not medical or dietary advice, and a ratio is not a recommendation.</p>
      {TOPICS.map((t) => {
        const list = ARTICLES.filter((a) => a.topic === t.id);
        if (list.length === 0) return null;
        return (
          <section key={t.id} class="topic" aria-labelledby={`topic-${t.id}`}>
            <h2 id={`topic-${t.id}`}>{t.title}</h2>
            <p class="muted">{t.blurb}</p>
            <ul class="article-cards">
              {list.map((a) => (
                <li key={a.slug} class="article-card">
                  <h3><Link href={articlePath(a.slug)}>{a.title}</Link></h3>
                  <p>{a.description}</p>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      <p><Link href="/methodology">Read the methodology</Link> or <Link href="/search">start a search</Link>.</p>
    </div>
  );
}
