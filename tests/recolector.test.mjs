import test from "node:test";
import assert from "node:assert/strict";

process.env.OPENAI_API_KEY ||= "test-key";

const { extraerArregloJson, recolectarTema } =
  await import("../recolector.mjs");

test("extrae un arreglo JSON completo rodeado por texto", () => {
  const texto =
    'Resultado: [{"titulo":"A","resumen":"B","fuente":"C","url":"https://example.com"}]';

  assert.deepEqual(extraerArregloJson(texto), [
    {
      titulo: "A",
      resumen: "B",
      fuente: "C",
      url: "https://example.com",
    },
  ]);
});

test("extrae el arreglo desde un objeto estructurado", () => {
  const texto =
    '{"novedades":[{"titulo":"A","resumen":"B","fuente":"C","url":"https://example.com"}]}';

  assert.equal(extraerArregloJson(texto).length, 1);
});

test("rechaza un arreglo JSON incompleto", () => {
  assert.throws(
    () => extraerArregloJson('[{"titulo":"A"'),
    /incompleto/,
  );
});

test("reintenta una respuesta JSON incompleta y acepta el segundo intento", async () => {
  let llamadas = 0;
  const fetchMock = async () => {
    llamadas += 1;

    if (llamadas === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: "incomplete",
          output: [
            {
              type: "message",
              content: [
                {
                  type: "output_text",
                  text: '[{"titulo":"Truncada"',
                },
              ],
            },
          ],
        }),
      };
    }

    return {
      ok: true,
      status: 200,
      json: async () => ({
        status: "completed",
        output: [
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: '{"novedades":[{"titulo":"Completa","resumen":"Resumen","fuente":"Fuente","url":"https://example.com"}]}',
              },
            ],
          },
        ],
      }),
    };
  };

  const noticias = await recolectarTema(
    {
      id: "prueba",
      consulta: "Novedades de prueba",
      nombre: "Prueba",
    },
    { novedades: [] },
    fetchMock,
  );

  assert.equal(llamadas, 2);
  assert.equal(noticias.length, 1);
  assert.equal(noticias[0].titulo, "Completa");
});

test("no reintenta errores permanentes de OpenAI", async () => {
  let llamadas = 0;
  const fetchMock = async () => {
    llamadas += 1;
    return {
      ok: false,
      status: 400,
      text: async () => "Solicitud inválida",
    };
  };

  await assert.rejects(
    recolectarTema(
      { id: "prueba", consulta: "Novedades", nombre: "Prueba" },
      { novedades: [] },
      fetchMock,
    ),
    /HTTP 400/,
  );
  assert.equal(llamadas, 1);
});
