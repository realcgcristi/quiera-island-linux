/**
 * quiera's languages. texts live in one dictionary per language: `fr` is
 * the source, and `en` must have every entry (its type is `fr`'s), so a
 * text missing in english fails the build.
 *
 * the language is the setting's, or for "system" windows' display
 * language (the web view's navigator.language): french for french,
 * english for everything else.
 */
import { useSettings, settingsNow } from "../settings/store";
import type { Language } from "../ipc/settings";
import { fr } from "./fr";
import { en } from "./en";

export type Messages = typeof fr;
export type Lang = "fr" | "en";

export function resolveLang(setting: Language, system = navigator.language): Lang {
  if (setting === "fr" || setting === "en") return setting;
  return system.toLowerCase().startsWith("fr") ? "fr" : "en";
}

const DICTIONARIES: Record<Lang, Messages> = { fr, en };

/** the texts in the current language, re-rendering when it changes. */
export function useT(): Messages {
  return DICTIONARIES[resolveLang(useSettings().general.language)];
}

/** the texts now, outside react. */
export function tNow(): Messages {
  return DICTIONARIES[resolveLang(settingsNow().general.language)];
}

/** "fr-fr" or "en-gb": for dates, numbers and sorting. */
export function localeOf(lang: Lang): string {
  return lang === "fr" ? "fr-FR" : "en-GB";
}

export function useLang(): Lang {
  return resolveLang(useSettings().general.language);
}
