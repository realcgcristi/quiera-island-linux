import React from "react";
import { inject } from "@vercel/analytics";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/inter";
import "@fontsource-variable/urbanist";
import "./demo/island.css";
import App from "./App";
import type { Lang } from "./i18n";
import "./styles.css";

const root = document.getElementById("root") as HTMLElement;
// each language has its own page: quiera.eu in french, quiera.eu/en/ in english.
const lang: Lang = document.documentElement.lang === "en" || location.pathname.startsWith("/en/") ? "en" : "fr";
const app = (
  <React.StrictMode>
    <App lang={lang} />
  </React.StrictMode>
);

// visits counted by vercel web analytics: no cookies, nothing personal kept.
inject();

// the built page arrives already rendered (scripts/prerender.mjs): take it over.
if (root.hasChildNodes()) ReactDOM.hydrateRoot(root, app);
else ReactDOM.createRoot(root).render(app);
