import { Logo } from "../brand/Logo";
import { Link } from "../site/router";
import { ARTICLES, articlePath } from "../learn/index";

// Website-first homepage (M44): educational content only. Product search and rankings are described as in development and
// are never shown as working.
export function HomePage() {
  return (
    <div class="home">
      <section class="hero" aria-labelledby="home-title">
        <Logo size="lg" />
        <h1 id="home-title" class="hero-title" tabIndex={-1}>Understand nutrition labels and nutrient ratios</h1>
        <p class="hero-sub">ValueScope is an independently operated educational website. Its guides explain how to read Nutrition Facts and Supplement Facts labels and how to compare products by the ratio of two nutrients, such as protein per calorie.</p>
        <p><Link class="btn btn-primary" href="/learn">Browse the Learn guides</Link></p>
      </section>

      <section class="examples" aria-labelledby="guides-title">
        <h2 id="guides-title">Guides</h2>
        <ul class="chip-list">
          {ARTICLES.map((a) => <li key={a.slug}><Link class="chip" href={articlePath(a.slug)}>{a.title}</Link></li>)}
        </ul>
      </section>

      <section class="how" aria-labelledby="how-title">
        <h2 id="how-title">What ValueScope is building</h2>
        <p>Product search, rankings by a ratio of any two nutrients, and side-by-side comparison are being developed. They are not available yet, and the site currently shows no product data, prices or rankings.</p>
        <p>When they become available, rankings will use only values read from each product's own label, every value will be marked unverified, and products that cannot be ranked will be listed with the reason.</p>
        <p class="muted"><Link href="/methodology">Read the methodology</Link> or <Link href="/about">learn more about ValueScope</Link>.</p>
      </section>
    </div>
  );
}
