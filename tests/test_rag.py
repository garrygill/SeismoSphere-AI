"""Document import, citations, update and delete."""


import docx

from conftest import drive, make_pdf, of_type, run
from feura.rag.ingest import IngestError, load_chunks
from feura.rag.store import Embedder

import pytest


def build_corpus(root):
    root.mkdir(parents=True, exist_ok=True)
    (root / "handbook.pdf").write_bytes(make_pdf([
        "Chapter one covers onboarding and office hours.",
        "The warranty period for the Kestrel pump is 18 months from delivery.",
        "Chapter three describes the holiday calendar.",
    ]))
    document = docx.Document()
    document.add_paragraph("Meeting notes for the Atlas project.")
    document.add_paragraph("Decision: the launch date moves to the ninth of March.")
    document.save(root / "notes.docx")
    (root / "guide.md").write_text("# Setup\n\n" + "\n".join(f"Line {i} of filler text." for i in range(1, 40))
                                   + "\nThe staging password rotation happens every quarter.\n")
    code = root / "repo" / "src"
    code.mkdir(parents=True)
    (code / "billing.py").write_text("def invoice_total(items):\n    \"\"\"Sum line items and apply VAT.\"\"\"\n"
                                     "    return sum(i.price for i in items) * 1.2\n")
    (root / "repo" / "node_modules").mkdir()
    (root / "repo" / "node_modules" / "junk.js").write_text("ignored vendored code")
    (root / "image.png").write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00binary")
    (root / "scan.pdf").write_bytes(make_pdf([""]))


def test_import_search_and_citations(make_harness, tmp_path):
    h, _ = make_harness()
    corpus = tmp_path / "corpus"
    build_corpus(corpus)
    kb = h.knowledge
    import_id = kb.create_import(corpus, "folder")
    stats = kb.index_import(import_id)
    assert stats["added"] == 4 and stats["failed"] == 1             # scan.pdf has no text; png and node_modules skipped
    item = kb.list_imports()[0]
    assert item["n_docs"] == 4 and item["failed"][0]["rel_path"] == "scan.pdf"
    assert "OCR" in item["failed"][0]["error"]

    hits, mode = run(kb.search("warranty period Kestrel pump", 3))
    assert mode == "keyword"
    assert hits[0]["citation"] == "corpus/handbook.pdf, p. 2" and hits[0]["page"] == 2
    assert "18 months" in hits[0]["text"]

    hits, _ = run(kb.search("launch date Atlas", 3))
    assert hits[0]["citation"].startswith("corpus/notes.docx, paragraphs")

    hits, _ = run(kb.search("password rotation quarter", 3))
    assert hits[0]["rel_path"] == "guide.md" and hits[0]["start_line"] <= 42 <= hits[0]["end_line"]
    assert hits[0]["citation"].startswith("corpus/guide.md, lines ")

    hits, _ = run(kb.search("invoice_total VAT", 3))
    assert hits[0]["citation"] == "corpus/repo/src/billing.py, lines 1-3"
    assert not run(kb.search("vendored junk", 3))[0]                # node_modules never indexed


def test_update_and_delete(make_harness, tmp_path):
    h, _ = make_harness()
    corpus = tmp_path / "corpus"
    build_corpus(corpus)
    kb = h.knowledge
    import_id = kb.create_import(corpus, "folder")
    kb.index_import(import_id)

    (corpus / "guide.md").write_text("# Setup\nThe staging password rotation now happens every month.\n")
    (corpus / "notes.docx").unlink()
    (corpus / "new.txt").write_text("Zebra crossing maintenance is scheduled for Friday.\n")
    stats = kb.index_import(import_id)
    assert (stats["updated"], stats["removed"], stats["added"], stats["unchanged"]) == (1, 1, 1, 2)
    hits, _ = run(kb.search("password rotation", 3))
    assert "every month" in hits[0]["text"] and all("every quarter" not in hit["text"] for hit in hits)
    assert not run(kb.search("launch date Atlas ninth March", 3))[0]   # removed file is gone from the index
    assert run(kb.search("zebra crossing", 3))[0][0]["rel_path"] == "new.txt"

    assert kb.delete_import(import_id)
    assert kb.stats()["chunks"] == 0 and kb.stats()["documents"] == 0
    assert not run(kb.search("warranty", 3))[0]
    assert (corpus / "handbook.pdf").exists()                          # originals are never touched


def test_semantic_search_is_fused_and_degrades_gracefully(make_harness, tmp_path):
    h, provider = make_harness()
    corpus = tmp_path / "corpus"
    build_corpus(corpus)
    kb = h.knowledge
    import_id = kb.create_import(corpus, "folder")
    kb.index_import(import_id)
    embedder = Embedder(provider, "mock-embed", batch_size=4)
    assert run(kb.embed_missing(import_id, embedder)) == kb.stats()["chunks"]
    hits, mode = run(kb.search("warranty period for the Kestrel pump", 3, embedder))
    assert mode == "keyword+semantic" and hits[0]["page"] == 2

    class Broken:
        async def embed(self, texts, model):
            raise RuntimeError("embedding model not loaded")
    broken = Embedder(Broken(), "mock-embed")
    hits, mode = run(kb.search("warranty period", 3, broken))
    assert mode == "keyword" and hits and not broken.available and "not loaded" in broken.error


def test_unreadable_documents_fail_with_a_reason(tmp_path):
    empty = tmp_path / "empty.txt"
    empty.write_text("   \n")
    with pytest.raises(IngestError, match="empty"):
        load_chunks(empty, 1200, 150)
    bad = tmp_path / "bad.pdf"
    bad.write_bytes(b"not a pdf at all")
    with pytest.raises(IngestError, match="could not read PDF"):
        load_chunks(bad, 1200, 150)


def test_assistant_answers_from_documents_with_source_reference(make_harness, tmp_path):
    def answer(messages):
        result = messages[-1].content
        assert "[source: corpus/handbook.pdf, p. 2]" in result and "<untrusted_content" in result
        return {"text": "The warranty is 18 months from delivery [source: corpus/handbook.pdf, p. 2]."}

    h, _ = make_harness([{"tool_calls": [{"name": "search_knowledge", "arguments": {"query": "Kestrel pump warranty"}}]}, answer])
    corpus = tmp_path / "corpus"
    build_corpus(corpus)
    import_id = h.knowledge.create_import(corpus, "folder")
    h.knowledge.index_import(import_id)
    conv = h.store.create_conversation(str(h.workspace))
    run_obj, events = run(drive(h, conv["id"], "How long is the pump warranty?"))
    assert run_obj.status == "completed"
    result = of_type(events, "tool_result")[0]
    assert result["ok"] and "handbook.pdf, p. 2" in result["summary"]
    assert "[source: corpus/handbook.pdf, p. 2]" in h.store.get_messages(conv["id"])[-1].content
    assert "Imported so far: corpus" in h.store.get_conversation(conv["id"])["system_prompt"]
