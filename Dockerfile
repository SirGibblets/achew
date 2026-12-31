# Stage 1: Frontend build
FROM node:24.16.0-alpine3.24 AS frontend-builder

WORKDIR /app/frontend

# Copy frontend package files
COPY frontend/package*.json ./

# Install dependencies
RUN npm ci

# Copy frontend source code
COPY frontend/ ./

# Build the frontend
RUN npm run build

# Create license notices for frontend dependencies
RUN node scripts/generate-notices.mjs > frontend-notices.txt

# Stage 2: Backend and final image
FROM astral/uv:0.11.21-python3.11-trixie-slim

# Build arguments for image metadata
ARG VERSION="UNKNOWN"
ARG REVISION=""
ARG BUILD_DATE=""
ARG BUILD_META=""
ARG LEGACY_CPU=0

ENV MODEL_CACHE_DIR="/root/.cache/huggingface/hub"
# Tells the app it runs from this image, which updates by pulling a new one (see routes/update.py)
ENV ACHEW_DOCKER="1"
# Opt-in cache of audio files downloaded from Audiobookshelf; set it to a writable directory to enable
ENV ACHEW_AUDIO_CACHE_DIR=""
ENV BUILD_META="${BUILD_META}"

# Container image metadata
LABEL org.opencontainers.image.authors="Sir Gibblets <gibbletssir@gmail.com>" \
    org.opencontainers.image.title="Achew" \
    org.opencontainers.image.description="Audiobook Chapter Extraction Wizard for Audiobookshelf" \
    org.opencontainers.image.version="${VERSION}" \
    org.opencontainers.image.revision="${REVISION}" \
    org.opencontainers.image.created="${BUILD_DATE}" \
    org.opencontainers.image.source="https://github.com/SirGibblets/achew" \
    org.opencontainers.image.documentation="https://hub.docker.com/r/sirgibblets/achew" \
    org.opencontainers.image.vendor="sirgibblets.com" \
    org.opencontainers.image.license="MIT"

# Install libgomp1 for VAD
RUN apt-get update && apt-get install -y --no-install-recommends \
    libgomp1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /achew

# Copy backend files
COPY backend/ ./

# Install Python dependencies using uv
RUN uv sync --locked

# When LEGACY_CPU=1, rebuild pywhispercpp from source without AVX2/FMA.
# The pre-built PyPI wheel includes AVX2 instructions in libggml-cpu.so that cause
# SIGILL (exit code 132) on CPUs without AVX2 support.
# See: https://github.com/SirGibblets/achew/issues/27
RUN if [ "$LEGACY_CPU" = "1" ]; then \
    apt-get update && apt-get install -y --no-install-recommends cmake g++ \
    && CMAKE_ARGS="-DGGML_NATIVE=OFF -DGGML_AVX2=OFF -DGGML_FMA=OFF" \
    uv pip install --reinstall --no-binary pywhispercpp "pywhispercpp==1.3.3" \
    && apt-get purge -y cmake g++ \
    && apt-get autoremove -y \
    && rm -rf /var/lib/apt/lists/*; \
    fi

# Copy in built frontend
COPY --from=frontend-builder /app/frontend/dist ../frontend/dist

# Create license notices for backend dependencies, combine with frontend notices.
# Every `uv run` here is --frozen, like run.sh: `uv sync --locked` above already checked
# the lock, and re-checking it sends a request to GitHub for every platform's achew-ffmpeg
# wheel, so a GitHub hiccup fails the build and no network stops the container starting.
COPY --from=frontend-builder /app/frontend/frontend-notices.txt ./frontend-notices.txt
RUN uv run --frozen python scripts/generate_notices.py \
    --title "Achew — Python dependencies" \
    --prepend frontend-notices.txt \
    --output THIRD_PARTY_NOTICES.txt \
    && rm frontend-notices.txt

# Expose port 8000
EXPOSE 8000

# Run the application
CMD ["uv", "run", "--frozen", "python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0"]