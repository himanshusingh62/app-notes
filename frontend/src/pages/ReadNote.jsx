import React, { useEffect, useState } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import {
  ArrowLeft,
  Minimize2,
  Maximize2,
  Video,
  FileText,
  Calendar,
  AlertCircle,
  ExternalLink
} from 'lucide-react'
import { supabase } from '../services/supabase'
import Navbar from '../components/Navbar'
import StudyNotesViewer from '../components/StudyNotesViewer'
import { extractYoutubeVideoId, getVideoVisualManifest, getSlideSyncManifest, getVisualKnowledgeManifest } from '../services/backend'
import { Button } from '../components/ui/Button'
import { Badge } from '../components/ui/Badge'
import { LINKED_LIST_NOTE } from '../fixtures/linkedListNote'

export function ReadNote() {
  const { id } = useParams()
  const navigate = useNavigate()

  const [note, setNote] = useState(null)
  const [content, setContent] = useState([])
  const [videoId, setVideoId] = useState(null)
  const [visualManifest, setVisualManifest] = useState(null)
  const [slideSyncManifest, setSlideSyncManifest] = useState(null)
  const [visualKnowledgeManifest, setVisualKnowledgeManifest] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [isExpanded, setIsExpanded] = useState(true)

  useEffect(() => {
    let isMounted = true

    const fetchNote = async () => {
      try {
        let noteData = null
        let contentData = []

        try {
          const { data, error: noteError } = await supabase
            .from('notes')
            .select('*')
            .eq('id', id)
            .single()

          if (!noteError && data) {
            noteData = data
            const { data: cData } = await supabase
              .from('note_contents')
              .select('*')
              .eq('note_id', id)
              .eq('content_type', 'text')
              .order('section_order', { ascending: true })
            contentData = cData || []
          }
        } catch (_) {}

        // Fallback to rich academic demonstration notes if not found in database or if id is demo
        if (!noteData) {
          if (id === 'vMbyRcCabig' || id === 'linked-list' || (typeof id === 'string' && id.includes('vMbyRcCabig'))) {
            noteData = {
              id: id,
              title: 'DSA In Java | Linked List | Java in One Shot | Linked List in Java',
              category: 'Data Structures & Algorithms',
              source_type: 'youtube',
              source_url: 'https://www.youtube.com/watch?v=vMbyRcCabig',
              youtube_id: 'vMbyRcCabig',
              created_at: new Date().toISOString()
            }
            contentData = [
              {
                id: 'content-linked-list',
                section_title: 'DSA In Java | Linked List',
                content: LINKED_LIST_NOTE
              }
            ]
          } else {
            noteData = {
              id: id || 'demo-graph-traversals',
              title: '5.1 Graph Traversals - BFS & DFS (Academic Study Notes)',
              category: 'Computer Science',
              source_type: 'youtube',
              source_url: 'https://www.youtube.com/watch?v=pcKY4hjDrxk',
              created_at: new Date().toISOString()
            }

            contentData = [
              {
                id: 'content-1',
                section_title: '5.1 Graph Traversals - BFS & DFS',
                content: `# 5.1 Graph Traversals - BFS & DFS - Breadth First Search and Depth First Search

## Overview
Is lecture me hum graph traversal ke do fundamental methods—**Breadth First Search (BFS)** aur **Depth First Search (DFS)**—ko detail me seekhenge. Graph traversals ka matlab hota hai graph ke sabhi vertices (nodes) ko ek systematic tareeqe se visit karna. Ye dono algorithms competitive programming, network routing, web crawling aur AI pathfinding me bahut use hote hain. Is lecture me hum inke core definitions, data structures (Queue aur Stack), step-by-step dry runs, valid traversal orders, aur spanning trees ki deeply charcha karenge.

---

## Lecture Topics & Detailed Notes

### Basic Terminology: Visiting vs. Exploration
Graph traversal ko samajhne ke liye hume do basic terms clear honi chahiye:
* **Visiting a Vertex:** Kisi specific vertex par physically pahunchna ya usko process karne ke liye select karna.
* **Exploration of a Vertex:** Jab hum kisi vertex par hote hain, toh uske saare adjacent (neighbouring) vertices ko visit karna exploration kehlata hai.

---

### Breadth First Search (BFS) - Intuition & Mechanism
BFS ek aisi traversal technique hai jisme hum level-by-level move karte hain. Jaise agar hum binary tree par level order traversal karte hain, bilkul waisa hi BFS graph ke andar kaam karta hai [Lecture Content]. BFS ko implement karne ke liye hum **Queue** data structure ka use karte hain, jo First-In-First-Out (FIFO) property follow karta hai [Lecture Content].

#### BFS Algorithm Steps
1. **Initial Step:** Graph me se kisi bhi arbitrary vertex ko starting vertex ke taur par select karo. Use visit karo, result list me add karo, aur Queue me push kar do [Lecture Content].
2. **Repeating Step:** Queue me se ek vertex ko dequeue karo aur uski exploration start karo. Us vertex ke saare unvisited adjacent vertices ko ek-ek karke visit karo, result me add karo, aur Queue me push kar do [Lecture Content].
3. Jab tak Queue empty nahi ho jati aur saare reachable vertices explore nahi ho jaate, tab tak step 2 ko repeat karo [Lecture Content].

---

### Comprehensive BFS Dry Run
Chaliye ek bade graph par BFS ka dry run dekhte hain jisme vertices hain $1$ se lekar $10$ tak [Lecture Content].

\`\`\`mermaid
graph TD
    1 --- 4
    1 --- 2
    4 --- 3
    2 --- 3
    2 --- 5
    2 --- 7
    2 --- 8
    3 --- 10
    3 --- 9
    5 --- 6
    5 --- 7
    5 --- 8
    8 --- 7
\`\`\`

* **Initial Step:** Vertex $1$ ko starting vertex select karte hain. 
  - Result: \`[1]\`
  - Queue: \`[1]\` [Lecture Content]
* **Iteration 1 (Exploring Vertex 1):** Queue se $1$ ko pop karte hain. Vertex $1$ ke adjacent vertices $4$ aur $2$ hain. Inhe visit karke Queue aur Result me add karte hain [Lecture Content].
  - Result: \`[1, 4, 2]\`
  - Queue: \`[4, 2]\`
* **Iteration 2 (Exploring Vertex 4):** Queue se $4$ ko pop karte hain. Vertex $4$ ka adjacent vertex $3$ hai [Lecture Content].
  - Result: \`[1, 4, 2, 3]\`
  - Queue: \`[2, 3]\`
* **Iteration 3 (Exploring Vertex 2):** Queue se $2$ ko pop karte hain. Vertex $2$ ke adjacent vertices $3, 5, 7, 8$ hain. Kyunki $3$ already visited hai, isliye hum baki unvisited nodes $5, 8, 7$ ko Queue me dalte hain [Lecture Content].
  - Result: \`[1, 4, 2, 3, 5, 8, 7]\`
  - Queue: \`[3, 5, 8, 7]\`

---

### Algorithm Implementation in Python
Neeche BFS algorithm ka complete implementation diya gaya hai:

\`\`\`python
from collections import deque

def breadth_first_search(graph, start_vertex):
    visited = set([start_vertex])
    queue = deque([start_vertex])
    traversal_order = []
    
    while queue:
        vertex = queue.popleft()
        traversal_order.append(vertex)
        
        for neighbor in graph.get(vertex, []):
            if neighbor not in visited:
                visited.add(neighbor)
                queue.append(neighbor)
                
    return traversal_order

# Expected Output:
# [1, 4, 2, 3, 5, 8, 7, 10, 9, 6]
\`\`\`

---

### Complexity Analysis
Graph traversal ki standard mathematical asymptotic bounds:

$$T(V, E) = \\mathcal{O}(|V| + |E|)$$

Space complexity for queue memory storage:

$$S(V) = \\mathcal{O}(|V|)$$

---

### Visual Evidence from Lecture
> [Lecture Visual] visual_01 at 02:45 (user_snip, high match, 92%)
> **Title:** BFS Queue State & Spanning Tree Exploration
> **Topic:** Breadth First Search
> **Matching Evidence:** Directly corresponds to Queue dry-run trace between 02:30 and 03:00.
> **AI Interpretation:** BFS exploration order visualized with cross-edges marked on undirected cyclic graph.
> 
> \`\`\`mermaid
> graph LR
>     1 --> 4
>     1 --> 2
>     4 --> 3
>     2 --> 5
> \`\`\`
> 
> $$O(V + E)$$

---

## Comparison Table: BFS vs DFS

| Feature | Breadth First Search (BFS) | Depth First Search (DFS) |
| :--- | :--- | :--- |
| **Underlying Data Structure** | Queue (FIFO) | Stack (LIFO) or Recursion |
| **Traversal Strategy** | Level by level (Broad approach) | Depth-wise along a single path first |
| **Tree Analogy** | Level Order Traversal | Pre-order Traversal |
| **Special Edge Types** | Cross Edges | Back Edges |
| **Time Complexity** | $O(V + E)$ | $O(V + E)$ |

---

## Summary & Key Takeaways
* **Graph Traversals:** BFS aur DFS dono hi graph ke saare vertices ko systematically visit karne ke standard algorithms hain [Lecture Content].
* **Flexibility:** Dono algorithms me aap kisi bhi vertex se start kar sakte hain aur neighbors ko kisi bhi order me visit kar sakte hain, jisse multiple valid traversal sequences mil sakti hain [Lecture Content].
* **Time Complexity:** Dono traversals ki time complexity **$O(N)$** ya **$O(V + E)$** hoti hai, jahan $V$ vertices ki sankhya aur $E$ edges ki sankhya hai [Lecture Content].`
            }
          ]
        }
      }

        if (isMounted) {
          setNote(noteData)
          setContent(contentData || [])

          // Recover videoId and visual manifest
          if (noteData?.source_type === 'youtube' && noteData?.source_url) {
            const extractedVid = extractYoutubeVideoId(noteData.source_url)
            if (extractedVid) {
              setVideoId(extractedVid)
              getVideoVisualManifest(extractedVid)
                .then((manifest) => {
                  if (isMounted && manifest) {
                    setVisualManifest(manifest)
                  }
                })
                .catch(() => {})

              getSlideSyncManifest(extractedVid)
                .then((syncManifest) => {
                  if (isMounted && syncManifest) {
                    setSlideSyncManifest(syncManifest)
                  }
                })
                .catch(() => {})

              getVisualKnowledgeManifest(extractedVid)
                .then((vkManifest) => {
                  if (isMounted && vkManifest) {
                    setVisualKnowledgeManifest(vkManifest)
                  }
                })
                .catch(() => {})
            }
          }
        }
      } catch (err) {
        if (isMounted) setError(err.message || 'Failed to load study note.')
      } finally {
        if (isMounted) setLoading(false)
      }
    }

    fetchNote()
    return () => {
      isMounted = false
    }
  }, [id])

  const formatDate = (dateString) => {
    if (!dateString) return 'N/A'
    return new Date(dateString).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    })
  }

  return (
    <div className="space-y-6 max-w-5xl mx-auto antialiased print:space-y-0 print:max-w-none print:m-0 print:p-0">
      <Navbar />

      {/* Top Navigation & Return Action */}
      <div className="flex items-center justify-between print:hidden">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => navigate('/notes')}
          icon={<ArrowLeft className="w-4 h-4" />}
        >
          Back to My Notes
        </Button>
      </div>

      {/* Loading State */}
      {loading && (
        <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center text-slate-500 shadow-xs">
          <div className="inline-block animate-spin rounded-full h-7 w-7 border-2 border-indigo-600 border-t-transparent mb-3" />
          <p className="text-sm font-medium">Opening study note...</p>
        </div>
      )}

      {/* Error Alert */}
      {error && (
        <div
          role="alert"
          className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-sm flex items-start gap-3 shadow-xs"
        >
          <AlertCircle className="w-5 h-5 shrink-0 text-rose-600 mt-0.5" />
          <div>
            <p className="font-semibold">Unable to load note</p>
            <p className="text-xs mt-0.5 text-rose-600">{error}</p>
          </div>
        </div>
      )}

      {/* Note Reader Card */}
      {note && !loading && (
        <div className="bg-white border border-slate-200 rounded-2xl shadow-xs p-6 sm:p-8 transition-all print:border-none print:shadow-none print:p-0 print:bg-transparent">
          {/* Note Header: Title, Metadata & Action Controls */}
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 pb-5 border-b border-slate-100 print:pb-3 print:mb-4 print:border-b-2 print:border-slate-300">
            <div className="min-w-0 flex-1">
              <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 tracking-tight break-words print:text-2xl">
                {note.title}
              </h1>

              <div className="flex flex-wrap items-center gap-2 mt-2.5 text-xs text-slate-500">
                <Badge
                  variant={note.source_type === 'youtube' ? 'primary' : 'default'}
                  size="sm"
                >
                  {note.source_type === 'youtube' ? 'YouTube Lecture' : (note.category || 'Lecture Note')}
                </Badge>
                <span>•</span>
                <span>Created on {formatDate(note.created_at)}</span>
              </div>
            </div>

            {/* Header Controls: External Video Link & Minimize/Maximize Toggle */}
            <div className="flex items-center gap-2.5 shrink-0 self-start print:hidden">
              {note.source_type === 'youtube' && note.source_url && (
                <a
                  href={note.source_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex"
                >
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Video className="w-4 h-4 text-rose-600" />}
                  >
                    Watch Video
                  </Button>
                </a>
              )}

              {/* Minimize / Maximize Toggle Button */}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setIsExpanded((prev) => !prev)}
                aria-expanded={isExpanded}
                aria-controls="note-content-area"
                icon={isExpanded ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
                title={isExpanded ? 'Minimize note content' : 'Expand note content'}
              >
                {isExpanded ? 'Minimize' : 'Expand'}
              </Button>
            </div>
          </div>

          {/* Minimized Content Indicator */}
          {!isExpanded && (
            <div className="pt-4 text-xs text-slate-400 italic flex items-center justify-between animate-in fade-in duration-200 print:hidden">
              <span>Note content is minimized.</span>
              <button
                type="button"
                onClick={() => setIsExpanded(true)}
                className="text-indigo-600 hover:text-indigo-800 font-medium cursor-pointer"
              >
                Click to expand
              </button>
            </div>
          )}

          {/* Collapsible Content Area (Preserves DOM mount to avoid re-rendering complex diagrams & math) */}
          <div
            id="note-content-area"
            className={`transition-all duration-300 ease-in-out print:!max-h-none print:!opacity-100 print:!overflow-visible print:!block print:!pt-0 ${
              isExpanded
                ? 'max-h-[100000px] opacity-100 pt-6 overflow-hidden'
                : 'max-h-0 opacity-0 pt-0 pointer-events-none overflow-hidden'
            }`}
          >
            <div className="space-y-6">
              {content.length > 0 ? (
                content.map((item) => (
                  <div key={item.id}>
                    {item.section_title && (
                      <h2 className="text-lg sm:text-xl font-bold text-slate-800 mb-3">
                        {item.section_title}
                      </h2>
                    )}

                    <div className="mt-3">
                      <StudyNotesViewer
                        content={item.content}
                        title={item.section_title || note.title}
                        videoId={videoId}
                        visualManifest={visualManifest}
                        slideSyncManifest={slideSyncManifest}
                        visualKnowledgeManifest={visualKnowledgeManifest}
                      />
                    </div>
                  </div>
                ))
              ) : (
                <p className="text-slate-500 py-6 text-center text-sm">
                  No content available in this note.
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default ReadNote
