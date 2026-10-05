import httpx

response = httpx.get(
    "https://api.nal.usda.gov/fdc/v1/foods/search",
    params={
        "api_key": "DEMO_KEY",
        "query": "Quest Protein Bar",
    },
)

data = response.json()

for food in data["foods"][:100]:
    print(food["description"])