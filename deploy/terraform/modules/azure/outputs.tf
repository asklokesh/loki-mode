# -----------------------------------------------------------------------------
# Azure Module Outputs
# -----------------------------------------------------------------------------

output "cluster_name" {
  description = "Name of the AKS cluster."
  value       = var.cluster_name
}

output "resource_group" {
  description = "Azure resource group name."
  value       = azurerm_resource_group.this.name
}

output "dashboard_url" {
  description = "URL of the Autonomi dashboard. Without domain_name the service is reachable only inside the cluster: the command that forwards it."
  value       = var.domain_name != "" ? "https://${var.domain_name}" : "kubectl port-forward -n ${var.helm_namespace} svc/autonomi-controlplane 47821:47821 (then open http://localhost:47821)"
}

output "kubeconfig_command" {
  description = "Command to configure kubectl."
  value       = "az aks get-credentials --resource-group ${azurerm_resource_group.this.name} --name ${var.cluster_name}"
}

output "storage_account_name" {
  description = "Azure Storage Account name."
  value       = azurerm_storage_account.autonomi.name
}

output "storage_container_name" {
  description = "Blob container name for checkpoints and audit."
  value       = azurerm_storage_container.autonomi.name
}
