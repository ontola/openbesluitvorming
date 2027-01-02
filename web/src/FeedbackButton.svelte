<script lang="ts">
  import { platformName, screenName } from "./client_context.ts";
  import { lastReportedError } from "./reporting.ts";

  const ISSUES_URL = "https://github.com/ontola/openbesluitvorming/issues";

  let dialogEl: HTMLDialogElement | undefined;
  let message = "";
  let contactEmail = "";
  let state: "form" | "sending" | "sent" | "unavailable" = "form";
  let errorText = "";
  let screen = "";
  let platform = "";
  let version = "";
  let errorId: string | null = null;

  async function open(): Promise<void> {
    if (state === "sent" || state === "unavailable") {
      state = "form";
    }
    errorText = "";
    screen = screenName(window.location);
    platform = platformName(window.navigator.userAgent);
    errorId = lastReportedError();
    dialogEl?.showModal();
    // Vooraf vragen of het kan: anders typt iemand een bericht dat nergens heen gaat.
    try {
      const status = (await (await fetch("/meldingen/status")).json()) as {
        feedback: boolean;
        version: string;
      };
      version = status.version;
      if (!status.feedback) {
        state = "unavailable";
      }
    } catch {
      state = "unavailable";
    }
  }

  async function submit(): Promise<void> {
    state = "sending";
    errorText = "";
    try {
      const response = await fetch("/meldingen/feedback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message, contactEmail, screen, platform, errorId }),
      });
      if (response.ok) {
        message = "";
        contactEmail = "";
        state = "sent";
        return;
      }
      errorText = ((await response.json()) as { error?: string }).error ?? "";
    } catch {
      // Geen verbinding: de standaardtekst hieronder klopt dan.
    }
    errorText ||= "Je bericht is niet aangekomen. Probeer het later opnieuw.";
    state = "form";
  }
</script>

<button type="button" class="feedback-button" on:click={open}>Feedback</button>

<!-- Toetsen blijven binnen het venster: de lezer eronder bladert op pijltjes. -->
<dialog
  bind:this={dialogEl}
  class="feedback-dialog"
  aria-labelledby="feedback-title"
  on:keydown|stopPropagation={() => {}}
>
  <h2 id="feedback-title">Feedback</h2>
  {#if state === "sent"}
    <p role="status">Bedankt, je bericht is verstuurd.</p>
    <div class="feedback-dialog__actions">
      <button type="button" class="primary-button" on:click={() => dialogEl?.close()}>Sluiten</button>
    </div>
  {:else if state === "unavailable"}
    <p role="status">
      Feedback versturen kan nu niet. Je kunt je vraag of suggestie wel op
      <a href={ISSUES_URL} rel="noopener noreferrer" target="_blank">GitHub</a> plaatsen. Berichten daar zijn openbaar.
    </p>
    <div class="feedback-dialog__actions">
      <button type="button" class="ghost-button" on:click={() => dialogEl?.close()}>Sluiten</button>
    </div>
  {:else}
    <form on:submit|preventDefault={submit}>
      <label for="feedback-message">Wat werkt niet, of wat kan beter?</label>
      <textarea id="feedback-message" bind:value={message} rows="5" maxlength="4000" required></textarea>

      <label for="feedback-email">Je e-mailadres, als je antwoord wilt (niet verplicht)</label>
      <input id="feedback-email" type="email" bind:value={contactEmail} maxlength="200" autocomplete="email" />

      <p class="feedback-dialog__context">
        We sturen mee: scherm ({screen}), {platform}{version ? `, versie ${version}` : ""}{errorId
          ? `, foutreferentie ${errorId.slice(0, 8)}`
          : ""}. Niet wat je zocht of welk document je open hebt. Noem dat zelf als het nodig is.
      </p>

      {#if errorText}
        <p class="feedback-dialog__error" role="alert">{errorText}</p>
      {/if}
      <div class="feedback-dialog__actions">
        <button type="button" class="ghost-button" on:click={() => dialogEl?.close()}>Annuleren</button>
        <button type="submit" class="primary-button" disabled={state === "sending"}>
          {state === "sending" ? "Versturen…" : "Versturen"}
        </button>
      </div>
    </form>
  {/if}
</dialog>
