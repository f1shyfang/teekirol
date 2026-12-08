from fastapi import FastAPI

app = FastAPI(title="teekirol AI service")


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}
