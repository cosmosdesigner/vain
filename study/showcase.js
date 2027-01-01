(function () {
  "use strict";

  const choices = document.getElementById("demo-choices");
  const status = document.getElementById("demo-status");
  const outcomes = Array.from(document.querySelectorAll("[data-outcome]"));

  function showOutcome(id, announce) {
    const active = outcomes.find(outcome => outcome.id === id);
    if (!active) return;
    for (const outcome of outcomes) outcome.hidden = outcome !== active;
    if (announce) status.textContent = `Outcome: ${active.querySelector("h3").textContent}.`;
  }

  showOutcome(choices.querySelector('input[name="outcome"]:checked').value, false);
  choices.addEventListener("change", ({ target }) => {
    if (target.name === "outcome" && target.checked) showOutcome(target.value, true);
  });
  choices.hidden = false;
})();
