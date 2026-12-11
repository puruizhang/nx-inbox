FROM python:3.12-alpine
RUN apk add --no-cache wget \
  && pip install --no-cache-dir fastapi uvicorn
WORKDIR /app
COPY app.py .
EXPOSE 8000
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000"]
