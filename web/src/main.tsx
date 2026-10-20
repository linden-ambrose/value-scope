// Entry. "@boot" resolves to src/boot-public.tsx in the public build and to src/preview/boot.tsx ONLY in
// `vite build --mode preview` (see vite.config.ts), so the public bundle never contains preview code or fixture data.
import { boot } from "@boot";
import "./styles.css";

const root = document.getElementById("app");
if (root !== null) boot(root);
