import { APP_TOKENS, frameLook, lookStyle, schemeMeta } from "../../../../../desktop/desktop/link/frame-look.mjs";
import { unshadow } from "../../../../../desktop/desktop/link/unshadow.mjs";
import { VIEW_GUARD, guardedPage } from "../../../../../desktop/desktop/view-guard.mjs";
import { rec } from "./lib.mjs";

const pages = [
  "",
  "<p>hello</p>",
  "<p style=\"color:red\">x</p>",
  "<p style=\"color: var(--ink)\">x</p>",
  "<p style=\"color: var(--ink, #f00)\">x</p>",
  "<p style=\"color: var(--brand)\">x</p>",
  "<style>:root{--ink:#123} p{color:var(--ink)}</style>",
  "<style>body{background:#fff;color:inherit}</style>",
  "<style>body{background: transparent; color: currentColor}</style>",
  "<style>p{border-color:red}</style>",
  "<style>p{background-color: var(--paper) !important}</style>",
  "<style>p{color:var(--nope, var(--ink))}</style>",
  "<style>p{color:var(--ink, red)}</style>",
  "<style>p{color:var(--ink, var(--faint, blue))}</style>",
  "<meta name=\"color-scheme\" content=\"light dark\"><p style=\"color:red\">",
  "<meta name=color-scheme content='dark'>",
  "<META NAME=\"COLOR-SCHEME\" CONTENT=\"Light ONLY\">",
  "<meta name=\"color-scheme\" content=\"nonsense\">",
  "<meta name=\"color-scheme\">",
  "<style>:root{color-scheme: dark}</style>",
  "<style>@media (prefers-color-scheme: dark){body{background:#000}}</style>",
  "<body bgcolor=\"#fff\">x</body>",
  "<body text=red>x</body>",
  "<font color=red>x</font>",
  "<div style='background:linear-gradient(red,blue)'>",
  "<div style=\"color:#fff;background:var(--canvas)\">",
  "<style>.a{--accent:#f0f;color:var(--accent)}</style>",
  "<style>.a { color : \n var( --ink , \n red ) }</style>",
  "<p style=\"color:\u00e9\">",
  "<style>p{ color:var(--ink) var(--muted) }</style>",
  "<style>p{color:rgb(1,2,3)}</style>",
  "<style>p{color:var(--ink, rgb(1,2,3))}</style>",
];
rec("look", "look", pages, (html) => frameLook(html));
rec("look", "meta", pages, (html) => schemeMeta(html));
rec("look", "style", ["own", "auto", "app"].flatMap((look) => ["light", "dark", undefined, "weird"].map((mode) => [look, mode])), ([look, mode]) => lookStyle(look, mode));
rec("look", "tokens", [0], () => APP_TOKENS);

const shadows = [
  "",
  "<template shadowrootmode=open><b>x</b></template>",
  "<templates shadowrootmode=open>",
  "<template data-a=\"shadowroot\" SHADOWROOTMODE='x'>",
  "<template\nshadowrootdelegatesfocus shadowrootmode=\"open\" >",
  "<template/shadowrootmode=open>",
  "<template =shadowrootmode>",
  "<template a=\"unclosed shadowrootmode=open>",
  "<template a='x'shadowrootmode=open>",
  "<script>var s='<template shadowrootmode=open>'</script><template shadowrootmode=open>",
  "<TEMPLATE ShadowRootMode=open><template shadowroot=open>",
  "<template a = b shadowrootmode = open>",
  "<template a=>shadowrootmode",
  "<template",
  "<template ",
  "<template shadowrootmode",
  "<template shadowrootmode=",
  "İ<template shadowrootmode=open>",
  "😀<template shadowrootmode=open>😀<template shadowrootmode=open>",
  "<svg><template shadowrootmode=open></svg>",
  "<template x=\"a>b\" shadowrootmode=open>",
];
rec("look", "unshadow", shadows, (html) => unshadow(html));
rec("look", "guarded", ["<p>x</p>", ""], (rest) => guardedPage(rest) === "<!doctype html><script>" + VIEW_GUARD + "</script>" + rest);
