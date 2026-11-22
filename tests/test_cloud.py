"""Local and cloud execution: who may carry out a task, handing a job over exactly once,
waiting for the PC, and a real second worker process."""

import json
import subprocess
import sys
import time
from pathlib import Path

import pytest

from conftest import run, tool_messages
from feura import jobs
from feura.agent import Harness
from feura.config import load_config
from support import actions_of, cloud_worker, crash, settle, until
from test_server import H, client_for

REPO = Path(__file__).resolve().parents[1]


@pytest.fixture
def make_cloud():
    made = []

    def factory(device, script=None):
        worker, provider = cloud_worker(device, script)
        made.append(worker)
        return worker, provider

    yield factory
    for worker in made:
        try:
            worker.store.close()
        except Exception:
            pass


def events(harness, job_id, kind):
    return [e for _, e in jobs.events_after(harness.store, job_id, 0) if e["type"] == kind]


def test_a_device_only_task_is_never_taken_by_the_cloud(make_harness, make_cloud):
    h, _ = make_harness([{"text": "unused"}])
    cloud, cloud_provider = make_cloud(h, [{"text": "The cloud must not answer this."}])

    async def scenario():
        conv = h.store.create_conversation(str(h.workspace))
        cid = conv["id"]
        job_id = h.submit(cid, "summarise my notes")["job_id"]
        await crash(h)                                                         # the PC goes away before doing anything
        for _ in range(3):
            await cloud.tick()
        assert cid not in cloud.active and jobs.claimable(cloud.store, "cloud") == []
        job = jobs.get(cloud.store, job_id)
        assert job["state"] == "running" and job["location"] == "device" and cloud_provider.requests == []
        wait = jobs.describe_wait(cloud.store, job, cloud.store.get_conversation(cid))
        assert wait == "Waiting for your PC. This task is set to run on this device only."

        h2, p2 = make_harness([{"text": "Done on the PC."}])                    # the PC is back
        await h2.tick()
        await settle(h2, cid)
        job = jobs.get(h2.store, job_id)
        assert job["state"] == "completed" and job["location"] == "device" and len(p2.requests) == 1

    run(scenario())


def test_cloud_work_needs_explicit_consent(make_harness):
    h, _ = make_harness()

    async def scenario():
        async with client_for(h) as c:
            cid = (await c.post("/api/conversations", json={}, headers=H)).json()["id"]
            for mode in ("cloud", "fallback"):
                refused = await c.patch(f"/api/conversations/{cid}/execution", json={"execution": mode}, headers=H)
                assert refused.status_code == 400 and "explicit permission" in refused.json()["error"]
            conv = h.store.get_conversation(cid)
            assert conv["execution"] == "device" and not conv["cloud_consent"]
            assert (await c.patch(f"/api/conversations/{cid}/execution", json={"execution": "moon"}, headers=H)).status_code == 400
            ok = (await c.patch(f"/api/conversations/{cid}/execution", json={"execution": "fallback", "cloud_consent": True}, headers=H)).json()
            assert ok["execution"] == "fallback" and ok["cloud_consent"] is True
            back = (await c.patch(f"/api/conversations/{cid}/execution", json={"execution": "device", "cloud_consent": True}, headers=H)).json()
            assert back == {"execution": "device", "cloud_consent": False, "copied": []}   # consent does not linger
            refused = await c.post("/api/tasks", json={"text": "hello", "execution": "cloud"}, headers=H)
            assert refused.status_code == 400 and len(h.store.list_conversations()) == 1

    run(scenario())


def test_a_fallback_task_is_handed_to_the_cloud_exactly_once(make_harness, make_cloud):
    h, p = make_harness([
        {"tool_calls": [{"name": "write_file", "arguments": {"path": "notes.txt", "content": "from the PC\n"}}]},
        {"text": "Thinking about the next step for a while.", "delay": 0.05, "chunk": 2},     # the PC dies during this
    ])
    cloud, cloud_provider = make_cloud(h, [{"text": "Finished in the cloud."}])
    (h.workspace / "attachments").mkdir()
    (h.workspace / "attachments" / "Plan.txt").write_text("the plan\n")

    async def scenario():
        async with client_for(h) as c:
            cid = (await c.post("/api/conversations", json={}, headers=H)).json()["id"]
            await c.patch(f"/api/conversations/{cid}/execution", json={"execution": "fallback", "cloud_consent": True}, headers=H)
            text = "Write notes for [[file:attachments/Plan.txt|Plan.txt]] and then summarise."
            job_id = (await c.post(f"/api/conversations/{cid}/messages", json={"text": text}, headers=H)).json()["job_id"]
            preview = (await c.get(f"/api/conversations/{cid}/execution")).json()
            assert preview["files"] == ["Plan.txt"] and preview["cloud_online"] is True
        # What the task needs was copied when the request was made, while the PC was still there.
        assert (cloud.workspace / "attachments" / "Plan.txt").read_text() == "the plan\n"
        await until(lambda: len(p.requests) == 2)                              # step one is done, step two is in flight
        await cloud.tick()
        assert cid not in cloud.active                                         # the PC is alive: the cloud keeps out
        await crash(h)
        await cloud.tick()
        assert cloud.active[cid].job_id == job_id
        await settle(cloud, cid)

        job = jobs.get(cloud.store, job_id)
        assert job["state"] == "completed" and job["location"] == "cloud" and job["attempts"] == 2
        notices = [e["message"] for e in events(cloud, job_id, "notice")]
        assert notices.count("Continued in the cloud after your device disconnected.") == 1
        starts = events(cloud, job_id, "run_started")
        assert [(s["location"], s["resumed"]) for s in starts] == [("device", False), ("cloud", True)]
        assert len(actions_of(cloud, cid, "write_file")) == 1                   # the PC's finished step was not repeated
        assert len(cloud_provider.requests) == 1
        runs = cloud.store.list_runs(cid)
        assert [(r["status"], r["location"]) for r in runs] == [("interrupted", "device"), ("completed", "cloud")]
        assert cloud.store.get_messages(cid)[-1].content == "Finished in the cloud."
        assert cloud.store.one("SELECT COUNT(*) AS n FROM jobs WHERE conversation_id=?", (cid,))["n"] == 1

        await cloud.tick()                                                     # nothing is left to pick up, anywhere
        h2, p2 = make_harness([{"text": "The PC must not run it again."}])
        await h2.tick()
        assert cid not in cloud.active and cid not in h2.active and p2.requests == []
        assert (h2.workspace / "notes.txt").read_text() == "from the PC\n"

    run(scenario())


def test_a_step_that_needs_the_pc_parks_the_job_until_the_pc_returns(make_harness, make_cloud):
    h, _ = make_harness()

    async def scenario():
        conv = h.store.create_conversation(str(h.workspace))
        cid = conv["id"]
        h.store.update_conversation(cid, execution="cloud", cloud_consent=1)
        out = h.submit(cid, "list my files")
        job_id = out["job_id"]
        assert out["run"] is None and jobs.get(h.store, job_id)["state"] == "queued"      # the PC does not run cloud-only work
        job = jobs.get(h.store, job_id)
        assert jobs.describe_wait(h.store, job, h.store.get_conversation(cid)) == "Waiting for a cloud worker. None is connected."
        await h.tick()
        assert cid not in h.active

        cloud, _ = make_cloud(h, [{"tool_calls": [{"name": "run_command", "arguments": {"command": "ls"}}]}])
        assert jobs.describe_wait(h.store, job, h.store.get_conversation(cid)) == "Queued for the cloud worker."
        await cloud.tick()
        await settle(cloud, cid)
        job = jobs.get(cloud.store, job_id)
        assert job["state"] == "waiting_device" and job["owner"] is None
        assert json.loads(job["needs"]) == {"text": "Waiting for your PC to access the terminal on your PC.",
                                            "what": "the terminal on your PC"}
        assert jobs.describe_wait(cloud.store, job, cloud.store.get_conversation(cid)) == "Waiting for your PC to access the terminal on your PC."
        assert events(cloud, job_id, "waiting_device")[0]["what"] == "the terminal on your PC"
        assert actions_of(cloud, cid, "run_command")[0]["status"] == "waiting" and tool_messages(cloud, cid) == []
        await cloud.tick()
        assert cid not in cloud.active                                         # only the PC can supply what is missing

        (h.workspace / "hello.txt").write_text("x")
        h2, p2 = make_harness([{"text": "There is one file: hello.txt."}])
        await h2.tick()
        assert h2.active[cid].job_id == job_id
        await settle(h2, cid)
        job = jobs.get(h2.store, job_id)
        assert job["state"] == "completed" and job["location"] == "device" and job["attempts"] == 2
        assert "hello.txt" in tool_messages(h2, cid)[0].content                  # the parked step ran once, on the PC
        assert [a["status"] for a in actions_of(h2, cid, "run_command")] == ["waiting", "ok"]
        assert "Continued on this PC now that it is back online." in [e["message"] for e in events(h2, job_id, "notice")]
        assert len(p2.requests) == 1

    run(scenario())


def test_a_file_that_exists_only_on_the_pc_makes_the_cloud_wait_for_it(make_harness, make_cloud):
    h, _ = make_harness([{"text": "Starting on the budget, this takes a moment.", "delay": 0.05, "chunk": 2}])
    cloud, _ = make_cloud(h, [{"tool_calls": [{"name": "read_file", "arguments": {"path": "Budget.csv"}}]}])
    (h.workspace / "Budget.csv").write_text("item,cost\nvenue,1200\n")           # never attached, so never uploaded

    async def scenario():
        conv = h.store.create_conversation(str(h.workspace))
        cid = conv["id"]
        h.store.update_conversation(cid, execution="fallback", cloud_consent=1)
        job_id = h.submit(cid, "total up Budget.csv")["job_id"]
        await crash(h)
        await cloud.tick()
        await settle(cloud, cid)
        job = jobs.get(cloud.store, job_id)
        assert job["state"] == "waiting_device"
        assert json.loads(job["needs"])["text"] == "Waiting for your PC to access Budget.csv."
        assert not (cloud.workspace / "Budget.csv").exists()

        h2, _ = make_harness([{"text": "The total is 1200."}])
        await h2.tick()
        await settle(h2, cid)
        assert jobs.get(h2.store, job_id)["state"] == "completed"
        assert "venue,1200" in tool_messages(h2, cid)[0].content
        assert h2.store.get_messages(cid)[-1].content == "The total is 1200."

    run(scenario())


def test_a_job_queued_for_another_worker_can_be_stopped(make_harness, make_cloud):
    h, _ = make_harness()

    async def scenario():
        conv = h.store.create_conversation(str(h.workspace))
        h.store.update_conversation(conv["id"], execution="cloud", cloud_consent=1)
        job_id = h.submit(conv["id"], "do it in the cloud")["job_id"]
        async with client_for(h) as c:
            assert (await c.post(f"/api/jobs/{job_id}/stop", json={}, headers=H)).json() == {"ok": True, "state": "cancelled"}
        cloud, cloud_provider = make_cloud(h, [{"text": "too late"}])
        await cloud.tick()
        assert conv["id"] not in cloud.active and cloud_provider.requests == []
        assert jobs.get(h.store, job_id)["state"] == "cancelled"

    run(scenario())


def test_a_separate_cloud_worker_process_completes_a_cloud_only_task(tmp_path):
    home, workspace, script = tmp_path / "home", tmp_path / "ws", tmp_path / "script.json"
    home.mkdir()
    script.write_text(json.dumps([{"text": "Done by the cloud worker process."}]), encoding="utf-8")
    (home / "config.toml").write_text(
        'active_provider = "mock"\n[workspace]\npath = %s\n[server]\nworker_interval = 0.2\n[embeddings]\nenabled = false\n'
        '[providers.mock]\ntype = "mock"\nenabled = true\nmodel = "scripted"\n[providers.mock.options]\nscript = %s\n'
        % (json.dumps(str(workspace)), json.dumps(str(script))), encoding="utf-8")
    harness = Harness(load_config(home), home)                                 # this process plays the PC
    try:
        conv = harness.store.create_conversation(str(harness.workspace))
        harness.store.update_conversation(conv["id"], execution="cloud", cloud_consent=1)
        out = harness.submit(conv["id"], "say something")
        assert out["run"] is None
        try:
            worker = subprocess.Popen([sys.executable, "-m", "feura", "worker", "--cloud", "--name", "Test cloud", "--home", str(home)],
                                      cwd=str(REPO), stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        except OSError as exc:                                                 # pragma: no cover
            pytest.skip(f"cannot start a second process here: {exc}")
        try:
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline and jobs.get(harness.store, out["job_id"])["state"] != "completed":
                assert worker.poll() is None, worker.stdout.read().decode("utf-8", "replace")
                time.sleep(0.1)
        finally:
            worker.terminate()
            try:
                worker.wait(15)
            except subprocess.TimeoutExpired:                                  # pragma: no cover
                worker.kill()
        job = jobs.get(harness.store, out["job_id"])
        assert job["state"] == "completed" and job["location"] == "cloud" and job["attempts"] == 1
        runs = harness.store.list_runs(conv["id"])
        assert len(runs) == 1 and runs[0]["location"] == "cloud" and runs[0]["worker"] != harness.worker_id
        assert harness.store.get_messages(conv["id"])[-1].content == "Done by the cloud worker process."
        names = {(w["role"], w["name"]) for w in jobs.workers(harness.store)}
        assert ("cloud", "Test cloud") in names and ("device", "This PC") in names
    finally:
        harness.store.close()
