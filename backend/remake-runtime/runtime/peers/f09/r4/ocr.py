# R4.1 portable adaptation. No system font or OCR engine is a runtime requirement. Unsupported recognition remains unavailable.
def recognize_pages(rows, *, method="adaptive", families=None, cancel=None):
    from engine.common.errors import check_cancel
    check_cancel(cancel, "f10_ocr")
    return dict(schema_version="f10.read.v4", algorithm_version="portable.no_ocr.1",
                method="unavailable", status="unavailable", reason="FONT_NOT_BUNDLED",
                pages=[], characters=None, external_text_used=False, model_calls=0)
