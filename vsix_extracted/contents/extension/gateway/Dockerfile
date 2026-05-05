FROM python:3.11-slim

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY main.py .

# MLX_BASE_URL and API_KEY can be overridden at docker run time with -e
ENV MLX_BASE_URL=http://host.docker.internal:8082
ENV API_KEY=loremipsomgutenmorgengunayden

EXPOSE 8000

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
