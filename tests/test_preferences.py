"""Appearance preferences are stored on the server so they follow the user."""

from conftest import run
from test_server import H, client_for


def test_theme_is_saved_validated_and_kept_with_other_preferences(make_harness):
    h, _ = make_harness([])

    async def scenario():
        async with client_for(h) as c:
            assert (await c.get("/api/preferences")).json() == {}                      # nothing chosen: the app uses Automatic
            saved = await c.put("/api/preferences", json={"theme": "evening"}, headers=H)
            assert saved.status_code == 200 and saved.json() == {"theme": "evening"}
            await c.put("/api/preferences", json={"appearance": "large"}, headers=H)
            assert (await c.get("/api/preferences")).json() == {"theme": "evening", "appearance": "large"}
            bad = await c.put("/api/preferences", json={"theme": "neon"}, headers=H)
            assert bad.status_code == 400 and (await c.get("/api/preferences")).json()["theme"] == "evening"
            assert (await c.put("/api/preferences", json={"theme": "night"})).status_code == 403   # needs the app's own header
            for choice in ("auto", "day", "night"):
                assert (await c.put("/api/preferences", json={"theme": choice}, headers=H)).json()["theme"] == choice

    run(scenario())
