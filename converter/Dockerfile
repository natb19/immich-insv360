FROM python:3.12-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg libimage-exiftool-perl \
 && rm -rf /var/lib/apt/lists/* \
 && pip install --no-cache-dir requests==2.32.3
WORKDIR /app
COPY insv360.py /app/insv360.py
ENTRYPOINT ["python", "-u", "/app/insv360.py"]
