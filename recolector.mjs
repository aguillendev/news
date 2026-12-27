import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const estadoPath = fileURLToPath(new URL("./estado.json", import.meta.url));
const apiKey = process.env.OPENAI_API_KEY;

if (!apiKey) {
  throw new Error("Falta la variable de entorno OPENAI_API_KEY.");
}

export function extraerArregloJson(texto) {
  const contenido = texto.trim();
  const inicio = contenido.indexOf("[");

  if (inicio === -1) {
    throw new Error("La respuesta del modelo no contiene un arreglo JSON.");
  }

  let profundidad = 0;
  let dentroDeCadena = false;
  let escape = false;

  for (let indice = inicio; indice < contenido.length; indice += 1) {
    const caracter = contenido[indice];

    if (dentroDeCadena) {
      if (escape) {
        escape = false;
      } else if (caracter === "\\") {
        escape = true;
      } else if (caracter === '"') {
        dentroDeCadena = false;
      }
      continue;
    }

    if (caracter === '"') {
      dentroDeCadena = true;
    } else if (caracter === "[") {
      profundidad += 1;
    } else if (caracter === "]") {
      profundidad -= 1;
      if (profundidad === 0) {
        let resultado;
        try {
          resultado = JSON.parse(contenido.slice(inicio, indice + 1));
        } catch {
          throw new Error(
            "El arreglo JSON de la respuesta del modelo está incompleto o mal formado.",
          );
        }
        if (!Array.isArray(resultado)) {
          throw new Error("La respuesta del modelo no es un arreglo JSON.");
        }
        return resultado;
      }
    }
  }

  throw new Error("El arreglo JSON de la respuesta del modelo está incompleto.");
}

export function obtenerFuentesWeb(respuesta) {
  const partes = respuesta.output?.flatMap((elemento) => elemento.content ?? []) ?? [];

  return partes
    .flatMap((parte) => parte.annotations ?? [])
    .filter(
      (anotacion) =>
        anotacion.type === "url_citation" &&
        typeof anotacion.url === "string" &&
        anotacion.url.length > 0,
    )
    .map((anotacion) => ({ uri: anotacion.url, title: anotacion.title }));
}

export function validarNoticia(noticia, indice, webs) {
  if (!noticia || typeof noticia !== "object" || Array.isArray(noticia)) {
    throw new Error(`La noticia ${indice + 1} no es un objeto JSON.`);
  }

  for (const campo of ["titulo", "resumen", "fuente", "url"]) {
    if (typeof noticia[campo] !== "string") {
      throw new Error(
        `La noticia ${indice + 1} no contiene el campo "${campo}" como texto.`,
      );
    }
  }

  const fuenteCitada = webs[indice] ?? webs[0];
  const url = noticia.url.trim() || fuenteCitada?.uri || "";
  const fuente = noticia.fuente.trim() || fuenteCitada?.title || "";

  return {
    titulo: noticia.titulo.trim(),
    resumen: noticia.resumen.trim(),
    fuente,
    url,
  };
}

export async function recolectarTema(
  tema,
  estado,
  fetchImpl = fetch,
  reintentos = 3,
) {
  const titulosRecientes = estado.novedades
    .filter((noticia) => noticia.temaId === tema.id)
    .slice(0, 8)
    .map((noticia) => noticia.titulo);

  const prompt = [
    `Consulta del tema: ${tema.consulta}`,
    "",
    "Busca en la web noticias recientes, reales y verificables que respondan a esta consulta.",
    "No inventes información ni enlaces. No repitas ninguna de las noticias indicadas abajo.",
    'Devuelve estrictamente un objeto JSON con la clave "novedades", sin bloques Markdown ni texto adicional.',
    'El valor de "novedades" debe ser un arreglo; cada elemento debe incluir exactamente estos campos de texto: "titulo", "resumen", "fuente" y "url".',
    'Si no encuentras novedades relevantes, devuelve {"novedades":[]}.',
    "",
    "Últimos títulos existentes que debes usar para deduplicar:",
    titulosRecientes.length > 0
      ? titulosRecientes.map((titulo) => `- ${titulo}`).join("\n")
      : "- Ninguno",
  ].join("\n");

  const endpoint = "https://api.openai.com/v1/responses";

  let ultimoError;

  for (let intento = 1; intento <= reintentos; intento += 1) {
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: "gpt-4.1-mini",
          instructions: [
            "Eres un recolector de novedades web. Usa la búsqueda web para encontrar noticias recientes, reales y verificables sobre la consulta.",
            "No inventes información ni enlaces y no repitas los títulos existentes que recibes.",
            'Responde estrictamente con un objeto JSON con la clave "novedades" y sin texto adicional. Cada elemento del arreglo debe contener únicamente los campos de texto "titulo", "resumen", "fuente" y "url".',
            'Si no encuentras novedades relevantes, responde con {"novedades":[]}.',
          ].join(" "),
          input: prompt,
          max_output_tokens: 4000,
          text: {
            format: {
              type: "json_schema",
              name: "novedades",
              strict: true,
              schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  novedades: {
                    type: "array",
                    items: {
                      type: "object",
                      additionalProperties: false,
                      properties: {
                        titulo: { type: "string" },
                        resumen: { type: "string" },
                        fuente: { type: "string" },
                        url: { type: "string" },
                      },
                      required: ["titulo", "resumen", "fuente", "url"],
                    },
                  },
                },
                required: ["novedades"],
              },
            },
          },
          tools: [{ type: "web_search_preview" }],
        }),
      });

      if (!response.ok) {
        const detalle = await response.text();
        if (
          intento < reintentos &&
          (response.status === 429 || response.status >= 500)
        ) {
          ultimoError = new Error(
            `OpenAI devolvió HTTP ${response.status} para el tema "${tema.id}": ${detalle}`,
          );
          await new Promise((resolve) =>
            setTimeout(resolve, 750 * 2 ** (intento - 1)),
          );
          continue;
        }
        const error = new Error(
          `OpenAI devolvió HTTP ${response.status} para el tema "${tema.id}": ${detalle}`,
        );
        error.noRetry = true;
        throw error;
      }

      const resultado = await response.json();
      const texto = resultado.output
        ?.filter((elemento) => elemento.type === "message")
        .flatMap((elemento) => elemento.content ?? [])
        .filter(
          (parte) =>
            parte.type === "output_text" && typeof parte.text === "string",
        )
        .map((parte) => parte.text)
        .join("");

      if (typeof texto !== "string" || texto.length === 0) {
        throw new Error(`OpenAI no devolvió contenido para el tema "${tema.id}".`);
      }

      if (resultado.status === "incomplete") {
        throw new Error(
          `OpenAI devolvió una respuesta incompleta para el tema "${tema.id}".`,
        );
      }

      const noticias = extraerArregloJson(texto);
      const webs = obtenerFuentesWeb(resultado);
      const titulosExistentes = new Set(
        estado.novedades
          .filter((noticia) => noticia.temaId === tema.id)
          .map((noticia) => noticia.titulo.trim().toLocaleLowerCase()),
      );

      return noticias
        .map((noticia, indice) => validarNoticia(noticia, indice, webs))
        .filter((noticia) => {
          const clave = noticia.titulo.toLocaleLowerCase();
          if (!clave || titulosExistentes.has(clave)) {
            return false;
          }
          titulosExistentes.add(clave);
          return true;
        })
        .map((noticia) => ({
          ...noticia,
          temaId: tema.id,
          fecha: new Date().toISOString(),
        }));
    } catch (error) {
      ultimoError = error;
      if (error.noRetry) {
        throw error;
      }
      if (intento < reintentos) {
        await new Promise((resolve) =>
          setTimeout(resolve, 750 * 2 ** (intento - 1)),
        );
      }
    }
  }

  throw (
    ultimoError ??
    new Error(
      `No se pudo recolectar el tema "${tema.id}" después de ${reintentos} intentos.`,
    )
  );
}

async function main() {
  const estado = JSON.parse(await readFile(estadoPath, "utf8"));

  if (!Array.isArray(estado.temas) || !Array.isArray(estado.novedades)) {
    throw new Error('estado.json debe contener arreglos "temas" y "novedades".');
  }

  const ahora = Date.now();

  for (const tema of estado.temas) {
    const ultimaEjecucion = Date.parse(tema.ultimaEjecucion);
    const frecuenciaMs = Number(tema.frecuenciaHoras) * 60 * 60 * 1000;

    if (
      !Number.isFinite(ultimaEjecucion) ||
      !Number.isFinite(frecuenciaMs) ||
      frecuenciaMs <= 0
    ) {
      throw new Error(`Configuración de frecuencia o fecha inválida: "${tema.id}".`);
    }

    if (ahora - ultimaEjecucion <= frecuenciaMs) {
      console.log(`Se omite "${tema.nombre}": aún no corresponde actualizar.`);
      continue;
    }

    const nuevasNoticias = await recolectarTema(tema, estado);
    estado.novedades = [...nuevasNoticias, ...estado.novedades].slice(0, 100);
    tema.ultimaEjecucion = new Date().toISOString();

    await writeFile(estadoPath, `${JSON.stringify(estado, null, 2)}\n`, "utf8");
    console.log(
      `"${tema.nombre}" actualizado: ${nuevasNoticias.length} novedad(es) nueva(s).`,
    );
  }
}

const esArchivoPrincipal =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (esArchivoPrincipal) {
  await main();
}
