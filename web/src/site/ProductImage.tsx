// Hot-linked product image (allowlisted Amazon image hosts only, via safeImageSrc). Never downloaded, proxied or cached by us.
import { useState } from "preact/hooks";
import { safeImageSrc } from "../lib";
import { LogoMark } from "../brand/Logo";

export function ProductImage(props: { readonly url: string | null | undefined; readonly class?: string }) {
  const src = safeImageSrc(props.url);
  const [failed, setFailed] = useState(false);
  if (src === null || failed) {
    return (
      <div class={`product-img product-img-placeholder ${props.class ?? ""}`}>
        <LogoMark class="placeholder-mark" />
        <span class="sr-only">No product image</span>
      </div>
    );
  }
  return (
    <div class={`product-img ${props.class ?? ""}`}>
      <img src={src} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onError={() => setFailed(true)} />
    </div>
  );
}
