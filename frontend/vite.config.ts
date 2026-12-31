import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

// Use the published support address without maintaining another copy.
const privacy = readFileSync(
  new URL("./public/privacy.html", import.meta.url),
  "utf8",
);
const contact = privacy.match(/href="(mailto:[^"?]+)"/)?.[1];
if (!contact) throw new Error("Missing privacy policy contact");

export default defineConfig({
  define: {
    "import.meta.env.FEEDBACK_LINK": JSON.stringify(
      contact + "?subject=Intervia%20feedback",
    ),
  },
});
