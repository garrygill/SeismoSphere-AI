// Chooses the theme before the page is first painted, so there is no flash of
// the wrong one. Loaded in <head>, before the stylesheet's first use.
//
//   day      the original black-on-white page
//   evening  warm paper with a golden sun going down behind two hills
//   night    the same page with the lights off
//   auto     follows this computer's clock: day from 6:00, evening from
//            17:00, night from 20:00 (the default)
(function () {
  "use strict";
  var COLORS = { day: "#fdfdfd", evening: "#fdf6e9", night: "#0f1012" };
  var choice = "auto";
  try { choice = window.localStorage.getItem("feura-theme") || "auto"; } catch (_) { /* private mode: keep the default */ }

  function forHour(hour) {
    if (hour >= 20 || hour < 6) return "night";
    return hour >= 17 ? "evening" : "day";
  }

  function apply(fade) {
    var theme = COLORS[choice] ? choice : forHour(new Date().getHours());
    var root = document.documentElement;
    if (root.dataset.theme === theme && root.dataset.themeChoice === choice) return theme;
    if (fade && root.dataset.theme && root.dataset.theme !== theme) {
      root.classList.add("theme-fade");
      window.setTimeout(function () { root.classList.remove("theme-fade"); }, 400);
    }
    root.dataset.theme = theme;
    root.dataset.themeChoice = choice;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", COLORS[theme]);
    return theme;
  }

  window.feuraTheme = {
    forHour: forHour,
    choice: function () { return choice; },
    current: function () { return document.documentElement.dataset.theme; },
    set: function (next) {
      choice = COLORS[next] ? next : "auto";
      try { window.localStorage.setItem("feura-theme", choice); } catch (_) { /* not stored; still applied */ }
      return apply(true);
    },
  };
  apply(false);
  // "Automatic" keeps following the clock while the page stays open.
  window.setInterval(function () { apply(true); }, 30000);
})();
