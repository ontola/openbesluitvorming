import "./../styles.css";
import { mount } from "svelte";
import App from "./App.svelte";
import FeedbackButton from "./FeedbackButton.svelte";
import { startAnalytics } from "./analytics.ts";
import { startErrorReporting } from "./reporting.ts";

// First, so an error while the app starts is reported too.
startErrorReporting();

const target = document.getElementById("app");

if (!target) {
  throw new Error("App root #app niet gevonden.");
}

mount(App, {
  target,
});

mount(FeedbackButton, { target: document.body });

startAnalytics();
