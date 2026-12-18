export default {
    "organizationId": "",
    "key": "",
    "host": "",
    "sources": [
        {
            "array": "files",
            "object": {
                "name": "index.html",
                "path": "/docs/state",
                "pathname": "/docs/state/index.html",
                "src": "{{./docs/index.html}}",
                "host": [
                    "*"
                ],
                "directory": "state",
                "content-type": "{{content-type}}",
                "public": "true"
            }
        }
    ]
};