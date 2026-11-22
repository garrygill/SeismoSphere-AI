"""Connected accounts. Email over SMTP is the first real one.

An account's settings (server, address) are stored in the database; its
password never is. The password lives in ``secrets.env`` in the feura data
folder (owner-only permissions, off limits to tools, masked in logs) or in an
environment variable. An account without a password is shown as not connected,
and the send tool then refuses instead of pretending.
"""

from __future__ import annotations

import hashlib
import json
import os
import smtplib
import ssl
import time
from email.message import EmailMessage
from email.utils import formatdate, getaddresses
from pathlib import Path

from .db import Store


def secret_name(address: str) -> str:
    return "FEURA_SMTP_" + hashlib.sha256(address.lower().encode()).hexdigest()[:12].upper()


def save_secret(home: Path, name: str, value: str) -> None:
    """Write NAME=value into secrets.env (replacing an earlier value) and load it."""
    path = home / "secrets.env"
    lines = [line for line in (path.read_text(encoding="utf-8").splitlines() if path.exists() else [])
             if not line.startswith(name + "=")]
    if value:
        lines.append(f"{name}={value}")
        os.environ[name] = value
    else:
        os.environ.pop(name, None)
    path.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def add_email(store: Store, *, address: str, host: str, port: int, security: str = "starttls", username: str = "",
              from_name: str = "") -> dict:
    address = address.strip()
    account_id = "email:" + address.lower()
    config = {"address": address, "host": host.strip(), "port": int(port), "security": security,
              "username": username.strip() or address, "from_name": from_name.strip(), "secret": secret_name(address)}
    store.execute("INSERT OR REPLACE INTO integrations(id,kind,name,config,created_at) VALUES(?,?,?,?,?)",
                  (account_id, "email_smtp", address, json.dumps(config), time.time()))
    return get(store, account_id)  # type: ignore[return-value]


def get(store: Store, account_id: str) -> dict | None:
    row = store.get("integrations", account_id)
    if row is None:
        return None
    row["config"] = json.loads(row["config"] or "{}")
    if row["kind"] == "email_smtp":
        secret = row["config"].get("secret", "")
        row["connected"] = bool(os.environ.get(secret)) or row["config"].get("security") == "none-no-auth"
        row["state"] = "Connected" if row["connected"] else "Not connected: no password is stored for this account"
    return row


def list_all(store: Store) -> list[dict]:
    return [get(store, r["id"]) for r in store.query("SELECT id FROM integrations WHERE kind<>'email_imap' ORDER BY created_at")]


def email_account(store: Store, wanted: str = "") -> dict | None:
    """The connected mail account to send from (a specific one when named)."""
    accounts = [a for a in list_all(store) if a and a["kind"] == "email_smtp" and a["connected"]]
    if wanted:
        accounts = [a for a in accounts if a["id"] == wanted or a["name"].lower() == wanted.lower()]
    return accounts[0] if accounts else None


def remove(store: Store, home: Path, account_id: str) -> bool:
    row = get(store, account_id)
    if row is None:
        return False
    if row["kind"] == "email_smtp":
        save_secret(home, row["config"].get("secret", ""), "")
    store.execute("DELETE FROM integrations WHERE id=?", (account_id,))
    return True


def _connect(config: dict, timeout: float = 20.0) -> smtplib.SMTP:
    host, port, security = config["host"], int(config["port"]), config.get("security", "starttls")
    if security == "ssl":
        client: smtplib.SMTP = smtplib.SMTP_SSL(host, port, timeout=timeout, context=ssl.create_default_context())
    else:
        client = smtplib.SMTP(host, port, timeout=timeout)
        client.ehlo()
        if security == "starttls":
            client.starttls(context=ssl.create_default_context())
            client.ehlo()
    password = os.environ.get(config.get("secret", ""), "")
    if password and security != "none-no-auth":
        client.login(config.get("username") or config["address"], password)
    return client


def test_email(account: dict) -> tuple[bool, str]:
    """Sign in to the mail server without sending anything."""
    try:
        client = _connect(account["config"], timeout=12.0)
        client.noop()
        client.quit()
        return True, f"Signed in to {account['config']['host']}."
    except (smtplib.SMTPException, OSError, ssl.SSLError) as exc:
        return False, f"Could not sign in to {account['config']['host']}: {exc}"


class SendOutcome(Exception):
    """Raised by ``send_email`` with ``uncertain=True`` when the server may
    have accepted the message before the connection broke."""

    def __init__(self, message: str, uncertain: bool) -> None:
        super().__init__(message)
        self.uncertain = uncertain


def send_email(account: dict, *, to: list[str], cc: list[str], subject: str, body: str, attachments: list[Path],
               operation_id: str) -> dict:
    """Send one message. Returns a receipt only when the server accepted it."""
    config = account["config"]
    message = EmailMessage()
    sender = f"{config['from_name']} <{config['address']}>" if config.get("from_name") else config["address"]
    message["From"] = sender
    message["To"] = ", ".join(to)
    if cc:
        message["Cc"] = ", ".join(cc)
    message["Subject"] = subject
    message["Date"] = formatdate(localtime=True)
    # The operation id is the Message-ID, so a provider that de-duplicates can.
    message["Message-ID"] = f"<{operation_id}@feura.local>"
    message.set_content(body)
    for path in attachments:
        message.add_attachment(path.read_bytes(), maintype="application", subtype="octet-stream", filename=path.name)
    recipients = [addr for _, addr in getaddresses([", ".join(to + cc)]) if addr]
    try:
        client = _connect(config)
    except smtplib.SMTPAuthenticationError as exc:
        raise SendOutcome(f"the mail server rejected the sign-in: {exc.smtp_error.decode('utf-8', 'replace') if isinstance(exc.smtp_error, bytes) else exc}", False) from exc
    except (smtplib.SMTPException, OSError, ssl.SSLError) as exc:
        raise SendOutcome(f"could not connect to {config['host']}: {exc}", False) from exc
    try:
        refused = client.send_message(message, from_addr=config["address"], to_addrs=recipients)
    except smtplib.SMTPRecipientsRefused as exc:
        raise SendOutcome(f"the mail server refused every recipient: {', '.join(exc.recipients)}", False) from exc
    except (smtplib.SMTPSenderRefused, smtplib.SMTPDataError) as exc:
        raise SendOutcome(f"the mail server rejected the message: {exc}", False) from exc
    except (smtplib.SMTPServerDisconnected, OSError) as exc:
        # The connection dropped after the message was offered: it may have been accepted.
        raise SendOutcome(f"the connection to {config['host']} was lost while sending", True) from exc
    finally:
        try:
            client.quit()
        except (smtplib.SMTPException, OSError):
            pass
    return {"provider": config["host"], "account": config["address"], "message_id": message["Message-ID"],
            "accepted": [r for r in recipients if r not in refused], "refused": sorted(refused),
            "at": time.strftime("%Y-%m-%d %H:%M:%S")}
